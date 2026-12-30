import { expect, it, vi } from 'vitest';
import { HistoryViewController, historyViewLeaves, historyWorkSummaries, mapHistoryViewMessages, projectHistoryView } from '@cindy/maker-shared/message-window';
import { createHistoryViewReader } from '../../../../../main/localDb/ipc/historyViewReader';
import { getRemoteHistoryView, makerChatStore, type HistoryChatMessage } from '@/lib/makerChatStore';
import type { Message, Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { aroundMessagesByClientIdFor, aroundMessagesFor } from '@/lib/makerTransport';
import { extendSessionHistoryLocation, joinSessionHistoryTail, locateSessionNavTarget, lastSectionAnchor, loadNewerSessionHistoryLocation, locateSessionHistoryHit, locateSessionSearchJump } from '../sessionHistoryLocation';
import { storedHistoryFixture, storedSubagentHistory } from './storedHistoryFixture';

vi.mock('@/lib/makerTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/makerTransport')>(), aroundMessagesByClientIdFor: vi.fn(), aroundMessagesFor: vi.fn(),
}));
vi.mock('@/lib/makerChatStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/makerChatStore')>();
  return { ...actual, getRemoteHistoryView: vi.fn(),
    makerChatStore: { ...actual.makerChatStore, loadAroundMessageClientId: vi.fn() } };
});

const missingForwardChannel = new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view-after' not allowed remotely");

type StoredMessage = Message & { content: string };

function toChatRow({ id, clientId, createdAt, rowid, role, content }: Message): HistoryChatMessage {
  return { id, clientId, createdAt, rowid, role, content: typeof content === 'string' ? content : JSON.stringify(content) ?? '' };
}

function storedMessage(n: number, role: Message['role'] = n % 2 ? 'user' : 'assistant'): StoredMessage {
  const suffix = String(n).padStart(4, '0');
  return { sessionId: 's', id: 'msg-' + suffix, clientId: 'client-' + suffix, rowid: n + 1,
    createdAt: new Date(n).toISOString(), role, content: 'message ' + suffix, agentMeta: null, toolUseId: null };
}

async function fixture(rows: Message[] = Array.from({ length: 1200 }, (_, i) => storedMessage(i + 1)), stale = false, sessionRevision?: () => string) {
  vi.clearAllMocks();
  remoteProjectsStore.setDeviceSessions('history-device', 'History Host', [{ id: 's' } as Session]);
  const list = async (_session: string, { limit, before, after }: { limit: number; before?: string; after?: string }) => (after
    ? rows.slice(rows.findIndex(row => row.id === after) + 1).slice(0, limit)
    : rows.slice(0, before ? rows.findIndex(row => row.id === before) : rows.length).slice(-limit)).reverse();
  const reader = createHistoryViewReader<(typeof rows)[number]>({
    list,
    anchor: async (_session, id) => rows.find(row => row.id === id)!,
    anchorByClientId: async (_session, clientId) => rows.find(row => row.clientId === clientId)!,
    running: () => false,
    ...(sessionRevision ? {
      revision: async () => sessionRevision(),
      outline: list,
      hydrate: async (_session: string, ids: string[]) => rows.filter(row => ids.includes(row.id)),
    } : {}),
  });
  const page = vi.fn(async (before?: string): Promise<import('@cindy/maker-shared/message-window').HistoryViewPage<HistoryChatMessage>> => {
    const result = await reader.page('s', before, true);
    return { ...result, items: mapHistoryViewMessages(result.items, messages => messages.map(toChatRow)) };
  });
  const pageAfter = vi.fn(async (opts: import('@cindy/maker-shared/message-window').HistoryViewAfterOptions) => {
    const result = await reader.pageAfter('s', opts);
    return { ...result, items: mapHistoryViewMessages(result.items, messages => messages.map(toChatRow)) };
  });
  const tail = new HistoryViewController<HistoryChatMessage>({
    page: (before) => page(before),
    pageAfter, expanded: vi.fn(), details: async (ref, after) => {
      const result = await reader.details('s', ref, after);
      return { ...result, messages: result.messages.map(toChatRow) };
    },
  });
  if (stale) await tail.restoreCachedView(async () => ({ ...tail.getSnapshot(), ...(await page()), ready: true }));
  else await tail.refresh();
  vi.mocked(getRemoteHistoryView).mockReturnValue(tail);
  vi.mocked(aroundMessagesByClientIdFor).mockImplementation(async (session, clientId, opts) => {
    const index = rows.findIndex(row => row.sessionId === session && row.clientId === clientId);
    const radius = opts?.radius ?? 0;
    return index < 0 ? [] : rows.slice(Math.max(0, index - radius), index + radius + 1);
  });
  vi.mocked(aroundMessagesFor).mockImplementation(async (session, id, opts) => {
    const index = rows.findIndex((row) => row.sessionId === session && row.id === id);
    const radius = opts?.radius ?? 0;
    return index < 0 ? [] : rows.slice(Math.max(0, index - radius), index + radius + 1);
  });
  const locate = (n: number, current = () => true) =>
    locateSessionHistoryHit('s', rows[n - 1].clientId, undefined, false, null, current);
  return { tail, rows, page, pageAfter, locate };
}

it.each([34, 36])('displays target %i from a bounded projected page with independent older and newer browsing', async n => {
  const { tail, page, pageAfter, locate } = await fixture();
  const snapshot = tail.getSnapshot();
  const direct = await locate(n);
  const reading = direct?.location;
  if (!reading) throw new Error('Missing direct history section');
  expect(page.mock.calls).toEqual([[undefined]]);
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({
    anchorId: 'client-' + String(n).padStart(4, '0'), anchorKind: 'clientId', inclusive: true, lazyDetails: true,
  });
  const messages = () => historyViewLeaves(reading.section.getSnapshot().items)
    .flatMap(item => item.type === 'messages' ? item.messages : []);
  expect(messages().some(row => row.clientId === 'client-' + String(n).padStart(4, '0'))).toBe(true);
  const first = messages()[0];
  const last = messages().at(-1)!;
  await reading.section.refresh(true);
  expect(messages()[0].createdAt < first.createdAt).toBe(true);
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('extended');
  expect(messages().at(-1)!.createdAt > last.createdAt).toBe(true);
  expect(new Set(messages().map(row => row.id)).size).toBe(messages().length);
  expect(tail.getSnapshot()).toBe(snapshot);
  await tail.refresh(true);
  expect(page).toHaveBeenLastCalledWith(snapshot.nextCursor);
  expect(makerChatStore.loadAroundMessageClientId).not.toHaveBeenCalled();
});

it.each(['unchanged', 'written'] as const)('keeps extending turn by turn through tool-heavy turns instead of joining the whole tail (session %s)', async session => {
  const rows: Message[] = [];
  const push = (role: Message['role'], content: unknown, toolUseId: string | null = null) => {
    const suffix = String(rows.length + 1).padStart(5, '0');
    rows.push({ sessionId: 's', id: 'msg-' + suffix, clientId: 'client-' + suffix,
      createdAt: new Date(rows.length + 1).toISOString(), rowid: rows.length + 1, role, content, agentMeta: null, toolUseId });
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
  const { page } = await fixture(rows, false, () => String(revision));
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

it.each(['ask_user', 'plan_review'] as const)('opens a cold global search hit for a %s card directly in a reading window', async (role) => {
  const rows = Array.from({ length: 1200 }, (_, i) => storedMessage(i + 1));
  const target = storedMessage(34, role);
  rows[33] = target;
  const { tail, page, pageAfter } = await fixture(rows);
  const snapshot = tail.getSnapshot();
  const tailLocate = vi.spyOn(tail, 'locate');
  const reading = (await locateSessionSearchJump('s', target.clientId, Date.parse(target.createdAt), null, () => true))?.location;
  if (!reading) throw new Error('Missing search reading section');
  expect(historyViewLeaves(reading.section.getSnapshot().items).flatMap(item => item.type === 'messages' ? item.messages : []))
    .toContainEqual(expect.objectContaining({ id: target.id, clientId: target.clientId, role }));
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({ anchorId: target.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true });
  expect(page.mock.calls).toEqual([[undefined]]);
  expect(tailLocate).not.toHaveBeenCalled();
  expect(tail.getSnapshot()).toBe(snapshot);
  expect(makerChatStore.loadAroundMessageClientId).not.toHaveBeenCalled();
});

it.each(['user', 'assistant'] as const)('opens a nested subagent %s after following all deferred detail cursors', async role => {
  const sessionId = 's';
  const stored = storedSubagentHistory(sessionId, true);
  const target = stored[role];
  const { tail, page, pageAfter, details, around } = await storedHistoryFixture(sessionId, stored.rows);
  vi.mocked(getRemoteHistoryView).mockReturnValue(tail);
  vi.mocked(aroundMessagesByClientIdFor).mockImplementation(around);
  const located = await locateSessionSearchJump(sessionId, target.clientId, Date.parse(target.createdAt), null, () => true);
  if (!located?.location) throw new Error('Missing subagent reading window');
  const snapshot = located.location.section.getSnapshot();
  const deferred = historyWorkSummaries(snapshot.items).find(summary => summary.parentToolUseId === stored.root);
  if (!deferred) throw new Error('Missing root Agent ownership');
  expect(deferred.startedAtMs).toBeLessThanOrEqual(Date.parse(target.createdAt));
  expect(deferred.endedAtMs).toBeGreaterThanOrEqual(Date.parse(target.createdAt));
  expect(snapshot.expanded.has(deferred.key)).toBe(true);
  expect(snapshot.details.get(deferred.key)).toMatchObject({ complete: true, messages: expect.arrayContaining([
    expect.objectContaining({ id: target.id, clientId: target.clientId, role, parentToolUseId: target.agentMeta?.parentUuid }),
  ]) });
  const reads = details.mock.calls.filter(([ref]) => ref.key === deferred.key);
  expect(reads.map(([, cursor]) => cursor)).toEqual([undefined, stored.notes.id]);
  const firstDetail: Awaited<ReturnType<typeof details>> = await details.mock.results[details.mock.calls.indexOf(reads[0])].value;
  expect(firstDetail.messages.some(row => row.clientId === target.clientId)).toBe(false);
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({ anchorId: target.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true });
  expect(page).toHaveBeenCalledOnce();
});

it.each(['user', 'assistant'] as const)('locates a folded subagent %s in the tail on a Host without a forward channel', async role => {
  const sessionId = 's';
  const stored = storedSubagentHistory(sessionId);
  const target = stored[role];
  const { tail, pageAfter, details, around } = await storedHistoryFixture(sessionId, stored.rows, missingForwardChannel);
  remoteProjectsStore.setDeviceSessions('history-device', 'History Host', [{ id: sessionId } as Session]);
  vi.mocked(getRemoteHistoryView).mockReturnValue(tail);
  vi.mocked(aroundMessagesByClientIdFor).mockImplementation(around);
  const tailLocate = vi.spyOn(tail, 'locate');
  expect(await locateSessionSearchJump(sessionId, target.clientId, undefined, null, () => true)).toEqual({ location: null });
  expect(pageAfter).toHaveBeenCalledOnce();
  expect(tailLocate).toHaveBeenCalledExactlyOnceWith(target.clientId, target.createdAt, expect.any(Function));
  expect(await tailLocate.mock.results[0].value).toMatchObject({ id: target.id, clientId: target.clientId, role });
  const snapshot = tail.getSnapshot();
  const deferred = historyWorkSummaries(snapshot.items).find(summary => summary.parentToolUseId === stored.root);
  if (!deferred) throw new Error('Missing deferred Agent in tail');
  expect(snapshot.details.get(deferred.key)).toMatchObject({ complete: true, messages: expect.arrayContaining([
    expect.objectContaining({ id: target.id }),
  ]) });
  expect(details).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ parentToolUseId: stored.root }), undefined);
});

it('shares the client ID and date checks for global and rail jumps, preserving their backfill options', async () => {
  const { rows } = await fixture();
  const target = rows[33];
  vi.mocked(getRemoteHistoryView).mockReturnValue(undefined);
  const load = vi.mocked(makerChatStore.loadAroundMessageClientId).mockResolvedValue(toChatRow(target));
  const time = Date.parse(target.createdAt);
  expect(await locateSessionSearchJump('s', target.clientId, time, null, () => true)).toEqual({ location: null });
  expect(await locateSessionNavTarget('s', target.clientId, time, null, () => true)).toEqual({ location: null });
  expect(load.mock.calls.map(([, , options]) => options)).toEqual([{ radius: 60 }, { radius: 60, skipBackfill: true }]);
  expect(await locateSessionSearchJump('s', target.clientId, time + 1, null, () => true)).toBeNull();
  expect(await locateSessionNavTarget('s', target.clientId, time + 1, null, () => true)).toBeNull();
  expect(await locateSessionSearchJump('s', 'unmatched', time, null, () => true)).toBeNull();
  expect(await locateSessionNavTarget('s', 'unmatched', time, null, () => true)).toBeNull();
});

it.each(['result', 'session'])('discards an earlier pending projection after a %s switch', async kind => {
  const { locate, pageAfter } = await fixture();
  const read = pageAfter.getMockImplementation()!;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  pageAfter.mockImplementationOnce(async opts => {
    const result = await read(opts);
    await delayed;
    return result;
  });
  let current = true;
  const old = locate(34, () => current);
  await vi.waitFor(() => expect(pageAfter).toHaveBeenCalledWith(expect.objectContaining({ anchorId: 'client-0034' })));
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
  const { locate, rows, page, tail } = await fixture(undefined, false, () => String(revision));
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
  const reading = (await locate(1156))?.location;
  if (!reading) throw new Error('Missing direct history section');
  const anchor = toChatRow(rows[1182]);
  vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([rows[1182]]);
  expect(await extendSessionHistoryLocation(reading, anchor, () => true)).toBe('connected');
  expect(await extendSessionHistoryLocation(reading, { ...anchor, id: 'other' }, () => true)).toBeNull();
});

it('does not publish a late fallback page into the tail after focus changed', async () => {
  const { rows, locate, tail, page, pageAfter } = await fixture();
  const original = tail.getSnapshot();
  pageAfter.mockRejectedValueOnce(missingForwardChannel);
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

it('joins the tail once the forward section reaches a strictly overlapping stored item', async () => {
  const { locate, tail } = await fixture();
  const reading = (await locate(1156))?.location;
  if (!reading) throw new Error('Missing direct history section');
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('connected');
  expect(tail.getSnapshot().items[0]).toMatchObject({ messages: [{ id: 'msg-1155' }] });
  expect(tail.getSnapshot().items.at(-1)).toMatchObject({ messages: [{ id: 'msg-1200' }] });
});

it('leaves a nonoverlapping section at the stored end and retries after the latest window becomes available', async () => {
  const { locate, rows, tail, page, pageAfter } = await fixture();
  const reading = (await locate(34))!.location!;
  pageAfter.mockResolvedValueOnce({ version: 1, items: [], hasMoreOlder: true, prevCursor: null,
    hasMoreNewer: false, nextNewerCursor: null, reachedStoredEnd: true });
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('reconnect-failed');
  expect(page).toHaveBeenCalledTimes(2);
  expect(reading.section.getSnapshot()).toMatchObject({ reconnectPending: true, hasMoreNewer: false });
  expect(tail.getSnapshot().items.at(-1)).toMatchObject({ messages: [{ id: 'msg-1200' }] });
  page.mockResolvedValue({ version: 1, items: projectHistoryView(rows.slice(40, 54).map(toChatRow), false, true),
    hasMore: false, nextCursor: null });
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('connected');
  expect(tail.getSnapshot().items[0]).toMatchObject({ messages: [{ id: 'msg-0033' }] });
});

it.each([
  missingForwardChannel.message,
  "[CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view-after' not allowed remotely",
  "No handler registered for 'local-db:messages:view-after'",
  "handler not registered: local-db:messages:view-after",
])('continues a reprojected legacy window after a missing channel response (%s)', async (errorMessage) => {
  const rows = Array.from({ length: 132 }, (_, n) =>
    storedMessage(n, n === 0 || n > 61 ? 'user' : n === 10 || n === 61 ? 'assistant' : 'thinking'));
  rows[61].agentMeta = { turnCompleted: true };
  const { page, pageAfter, locate } = await fixture(rows);
  pageAfter.mockRejectedValueOnce(new Error(errorMessage));
  const reading = (await locate(1))!.location!;
  const snapshot = reading.section.getSnapshot();
  expect(snapshot.legacyForwardOnly).toBe(true);
  expect(snapshot.items.map(({ key }) => key)).toEqual([
    'client-0000', 'work-client-0001', 'client-0010', 'work-client-0011',
  ]);
  expect(aroundMessagesByClientIdFor).toHaveBeenCalledWith('s', rows[0].clientId, { radius: 60 });
  expect(lastSectionAnchor(snapshot.items)).toEqual({ id: rows[59].id, endedAtMs: Date.parse(rows[59].createdAt) });
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('extended');
  expect(aroundMessagesFor).toHaveBeenCalledExactlyOnceWith('s', rows[59].id, { radius: 60 });
  expect(page).toHaveBeenLastCalledWith(rows[67].id);
  const following = reading.section.getSnapshot().items;
  expect(following.map(({ key }) => key)).toEqual([
    'client-0000', 'work-summary-client-0001',
    ...rows.slice(61, 67).map(({ clientId }) => clientId),
  ]);
  expect(historyWorkSummaries(following).some(({ firstMessageId, lastMessageId }) =>
    firstMessageId === rows[11].id && lastMessageId === rows[60].id)).toBe(true);
});

it.each(['History view scan budget exceeded', 'History page would split tool context'])(
  'advances with the short legacy candidate and reconnects after the long candidate fails with %s', async (message) => {
    const rows = Array.from({ length: 140 }, (_, index) => storedMessage(index, 'user'));
    const { tail, page, pageAfter } = await fixture(rows);
    const section = (await tail.openReadingWindow(rows[75].id, (row) => row.id === rows[65].id, () => true, true))!;
    const reading = { sessionId: 's', tail, section };
    const first = section.getSnapshot().items[0];
    expect(first.key).toBe(rows[55].clientId);
    page.mockRejectedValueOnce(new Error(`Error invoking remote method 'device-link:invoke': Error: [UNSUPPORTED_CAPABILITY] ${message}`));

    await expect(loadNewerSessionHistoryLocation(reading, () => true)).resolves.toBe('extended');
    expect(page.mock.calls.slice(2)).toEqual([[rows[134].id], [rows[82].id]]);
    expect(section.getSnapshot().items.at(-1)?.key).toBe(rows[81].clientId);
    for (let end = 88; end <= 116; end += 7) {
      await expect(loadNewerSessionHistoryLocation(reading, () => true)).resolves.toBe('extended');
      expect(section.getSnapshot().items.at(-1)?.key).toBe(rows[end].clientId);
    }
    await expect(loadNewerSessionHistoryLocation(reading, () => true)).resolves.toBe('connected');
    expect(tail.getSnapshot().items.map(({ key }) => key)).toEqual(rows.slice(55).map(({ clientId }) => clientId));
    expect(section.getSnapshot().reconnectPending).toBeUndefined();
    expect(pageAfter).not.toHaveBeenCalled();
  },
);

it.each(['PERMISSION_DENIED', 'INVOKE_TIMEOUT', 'DEVICE_LINK_NOT_CONNECTED'])(
  'propagates legacy candidate failure %s without trying another page', async (code) => {
    const rows = Array.from({ length: 140 }, (_, index) => storedMessage(index, 'user'));
    const { tail, page } = await fixture(rows);
    const section = (await tail.openReadingWindow(rows[75].id, (row) => row.id === rows[65].id, () => true, true))!;
    const before = section.getSnapshot();
    const error = new Error(`Error invoking remote method 'device-link:invoke': Error: [${code}] Forward history read failed`);
    page.mockRejectedValueOnce(error);

    await expect(loadNewerSessionHistoryLocation({ sessionId: 's', tail, section }, () => true)).rejects.toBe(error);
    expect(page.mock.calls.slice(2)).toEqual([[rows[134].id]]);
    expect(section.getSnapshot()).toBe(before);
  },
);

it.each([false, true])('opens a cold legacy target directly when the far page misses it or hits a range limit (budget=%s)', async (budget) => {
  const rows = Array.from({ length: 200 }, (_, index) => storedMessage(index));
  const { tail, page, pageAfter, locate } = await fixture(rows);
  pageAfter.mockRejectedValueOnce(missingForwardChannel);
  if (budget) page.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] History page would split tool context'));
  const locateOnTail = vi.spyOn(tail, 'locate');
  const reading = (await locate(41))?.location;
  expect(reading?.section.getSnapshot()).toMatchObject({ legacyForwardOnly: true, ready: true });
  const sectionRows = historyViewLeaves(reading!.section.getSnapshot().items)
    .flatMap((item) => item.type === 'messages' ? item.messages : []);
  expect(sectionRows.map(({ id }) => id)).toContain(rows[40].id);
  expect(page.mock.calls).toEqual([[undefined], [rows[100].id], [rows[48].id]]);
  expect(locateOnTail).not.toHaveBeenCalled();
});

it('aligns a reprojected legacy page that starts before the old middle window', async () => {
  const rows = Array.from({ length: 201 }, (_, n) => storedMessage(n,
    n <= 40 || n > 101 ? 'user' : n % 10 === 0 || n === 101 ? 'assistant' : 'thinking'));
  for (let index = 50; index <= 100; index += 10) rows[index].agentMeta = { assistantPhase: 'commentary' };
  rows[101].agentMeta = { turnCompleted: true };
  const { page, pageAfter, locate } = await fixture(rows);
  pageAfter.mockRejectedValueOnce(missingForwardChannel);
  const reading = (await locate(41))!.location!;
  const previous = reading.section.getSnapshot().items;
  const anchor = lastSectionAnchor(previous)!;
  expect(previous[0].key).toBe(rows[32].clientId);
  expect(anchor.id).toBe(rows[99].id);
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('extended');
  const candidate = await page.mock.results.at(-1)!.value;
  const candidateStart = rows.findIndex(({ clientId }) => clientId === candidate.items[0].key);
  expect(candidateStart).toBeGreaterThanOrEqual(0);
  expect(candidateStart).toBeLessThan(32);
  const items = reading.section.getSnapshot().items;
  expect(items[0].key).toBe(previous[0].key);
  expect(items.some(({ key }) => key === rows[40].clientId)).toBe(true);
  expect(items).toContainEqual(expect.objectContaining({ key: 'work-summary-client-0041',
    summary: expect.objectContaining({ firstMessageId: rows[41].id, lastMessageId: rows[100].id }),
  }));
  expect(items.find(({ key }) => key === rows[101].clientId)).toBeDefined();
  expect(items.at(-1)?.key).toBe(rows[106].clientId);
});

it('uses persisted row order to continue a legacy work range whose rows share one timestamp', async () => {
  const rows = Array.from({ length: 155 }, (_, n) => ({ ...storedMessage(n,
    n === 0 || n >= 76 ? 'user' : n === 10 || n === 75 ? 'assistant' : 'thinking'),
    createdAt: new Date(1).toISOString(),
  }));
  rows[10].agentMeta = { assistantPhase: 'commentary' };
  rows[75].agentMeta = { turnCompleted: true };
  const { page, pageAfter, locate } = await fixture(rows);
  pageAfter.mockRejectedValueOnce(missingForwardChannel);
  const reading = (await locate(11))!.location!;
  const anchor = lastSectionAnchor(reading.section.getSnapshot().items)!;
  expect(anchor.id).toBe(rows[69].id);
  const originalAround = vi.mocked(aroundMessagesFor).getMockImplementation()!;
  const around = await originalAround('s', anchor.id, { radius: 60 });
  expect(around[0].id).toBe(rows[9].id);
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('extended');
  expect(page).toHaveBeenLastCalledWith(rows[77].id);
  const items = reading.section.getSnapshot().items;
  expect(items.at(-1)?.key).toBe(rows[76].clientId);
  expect(historyWorkSummaries(items).some(({ firstMessageId, lastMessageId }) =>
    firstMessageId === rows[11].id && lastMessageId === rows[74].id)).toBe(true);
});

it.each([false, true])('locates the legacy anchor in the tail when neither candidate can extend the section (budget=%s)', async (budget) => {
  const rows = Array.from({ length: 201 }, (_, n) => storedMessage(n,
    n === 0 || n > 101 ? 'user' : n % 4 === 0 || n === 101 ? 'assistant' : 'thinking'));
  for (let index = 4; index <= 100; index += 4) rows[index].agentMeta = { assistantPhase: 'commentary' };
  rows[101].agentMeta = { turnCompleted: true };
  const { tail, page } = await fixture(rows);
  const section = (await tail.openReadingWindow(rows[100].id, (row) => row.id === rows[92].id, () => true, true))!;
  expect(section.getSnapshot().items[0].key).not.toBe(rows[0].clientId);
  expect(lastSectionAnchor(section.getSnapshot().items)?.id).toBe(rows[99].id);
  if (budget) {
    const error = new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
    page.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
  }
  expect(await loadNewerSessionHistoryLocation({ sessionId: 's', tail, section }, () => true)).toBe('connected');
  expect(page.mock.calls.slice(2, 5)).toEqual([[rows[159].id], [rows[107].id], [undefined]]);
  const snapshot = tail.getSnapshot();
  expect([...snapshot.details.values()].some((detail) => detail.messages.some(({ id }) => id === rows[99].id))).toBe(true);
  expect(snapshot.items.at(-1)?.key).toBe(rows[200].clientId);
  expect(section.getSnapshot().reconnectPending).toBeUndefined();
});

it.each(['open', 'continue'] as const)('reuses the older tail prefix when its deferred page finishes before section %s', async (phase) => {
  const rows = Array.from({ length: 100 }, (_, index) => storedMessage(index, 'user'));
  const { tail, page, pageAfter, locate } = await fixture(rows);
  expect(tail.getSnapshot().items.map(({ key }) => key)).toEqual(rows.slice(80).map(({ clientId }) => clientId));
  const readOlder = page.getMockImplementation()!;
  let resolveOlder!: () => void;
  const olderReply = new Promise<void>((resolve) => { resolveOlder = resolve; });
  page.mockImplementationOnce(async (before) => {
    const value = await readOlder(before);
    await olderReply;
    return value;
  });
  const older = tail.refresh(true);
  expect(tail.getSnapshot().loading).toBe(true);
  if (phase === 'open') {
    const readForward = pageAfter.getMockImplementation()!;
    let resolveForward!: () => void;
    const forwardReply = new Promise<void>((resolve) => { resolveForward = resolve; });
    pageAfter.mockImplementationOnce(async (opts) => {
      const value = await readForward(opts);
      expect(value.items.map(({ key }) => key)).toEqual(rows.slice(72, 92).map(({ clientId }) => clientId));
      await forwardReply;
      return value;
    });
    const pending = locate(73);
    expect(pageAfter).toHaveBeenCalledOnce();
    resolveOlder();
    await older;
    resolveForward();
    await expect(pending).resolves.toEqual({ location: null });
  } else {
    const target = rows[72];
    const { section } = (await tail.openReadingWindowFrom({ anchorId: target.id, inclusive: true },
      (row) => row.id === target.id, () => true))!;
    expect(section.getSnapshot().items.map(({ key }) => key)).toEqual(rows.slice(72, 92).map(({ clientId }) => clientId));
    await expect(section.loadNewer()).resolves.toBe('history-end');
    expect(section.getSnapshot().items.map(({ key }) => key)).toEqual(rows.slice(72).map(({ clientId }) => clientId));
    resolveOlder();
    await older;
    await expect(loadNewerSessionHistoryLocation({ sessionId: 's', tail, section }, () => true)).resolves.toBe('connected');
    expect(section.getSnapshot().reconnectPending).toBeUndefined();
  }
  expect(tail.getSnapshot().items.map(({ key }) => key)).toEqual(rows.slice(60).map(({ clientId }) => clientId));
  expect(tail.getSnapshot().nextCursor).toBe(rows[60].id);
  expect(page.mock.calls).toEqual([[undefined], [rows[80].id]]);
});

it.each([true, false])('refreshes a stale or lagging tail without losing the newer rows already read (stale=%s)', async (stale) => {
  const rows = Array.from({ length: 1200 }, (_, index) => storedMessage(index + 1));
  const { locate, tail, page } = await fixture(rows, stale);
  const before = tail.getSnapshot();
  expect(Boolean(before.stale)).toBe(stale);
  rows.push(...Array.from({ length: 4 }, (_, index) => storedMessage(1201 + index)));
  const reading = (await locate(1158))!.location!;
  expect(await reading.section.loadNewer()).toBe('extended');
  expect(await reading.section.loadNewer()).toBe('history-end');
  expect(reading.section.getSnapshot().items.at(-1)?.key).toBe('client-1204');
  expect(tail.getSnapshot()).toBe(before);
  expect(tail.absorbSection(reading.section)).toBe(false);
  expect(await loadNewerSessionHistoryLocation(reading, () => true)).toBe('connected');
  expect(page).toHaveBeenCalledTimes(2);
  expect(tail.getSnapshot().items.map(({ key }) => key)).toEqual(rows.slice(1156).map(({ clientId }) => clientId));
  expect(tail.getSnapshot().stale).toBe(false);
});

it('keeps range, permission, timeout and other-channel failures separate from forward compatibility', async () => {
  const { locate, pageAfter, page } = await fixture();
  for (const message of [
    "[NOT_FOUND] no local IPC handler for channel 'local-db:messages:view-after'",
    '[UNSUPPORTED_CAPABILITY] history range exceeds the scan limit',
    "[PERMISSION_DENIED] No handler for 'local-db:messages:view-after' because the device is unauthorized",
    "[INVOKE_TIMEOUT] channel 'local-db:messages:view-after' not registered",
    "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:messages:around' not allowed remotely",
    "No handler registered for 'local-db:messages:view-after-other'",
    "Permission denied: channel 'local-db:messages:view-after' not registered",
  ]) {
    const error = new Error(`Error invoking remote method 'device-link:invoke': Error: ${message}`);
    pageAfter.mockRejectedValueOnce(error);
    await expect(locate(34)).rejects.toBe(error);
  }
  expect(aroundMessagesByClientIdFor).not.toHaveBeenCalled();
  expect(page).toHaveBeenCalledTimes(1);
});

it('refreshes the overlapping tail before joining an opening page that already reached stored end', async () => {
  const rows = [4, 5, 6].map((index) => storedMessage(index, 'user'));
  const { locate, tail, page } = await fixture(rows, true);
  expect(tail.getSnapshot().items.map(({ key }) => key)).toEqual(rows.map(({ clientId }) => clientId));
  rows.splice(0, rows.length, ...Array.from({ length: 11 }, (_, index) => storedMessage(index, 'user')));
  expect(await locate(1)).toEqual({ location: null });
  expect(page).toHaveBeenCalledTimes(2);
  expect(tail.getSnapshot().items.map(({ key }) => key)).toEqual(rows.map(({ clientId }) => clientId));
  expect(tail.getSnapshot().stale).toBe(false);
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
