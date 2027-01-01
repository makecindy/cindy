import assert from 'node:assert/strict';
import test from 'node:test';
import { createHistoryViewReader } from '../../../desktop/src/main/localDb/ipc/historyViewReader.ts';
import { historyViewLeaves } from '@cindy/maker-shared/message-window';
import { readHostHistoryView } from './history.ts';

const row = (n, role = 'user') => ({
  id: String(n), clientId: `c${n}`, rowid: n, role,
  content: JSON.stringify(`row ${n}`), createdAt: new Date(1700000000000 + n).toISOString(),
});

const ids = (page) => historyViewLeaves(page.items)
  .flatMap((item) => item.type === 'messages' ? item.messages.map((entry) => entry.id) : []);

test('Host history replaces an abandoned older read when the client retries it', async () => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  const source = [row(0), row(1), row(2)];
  let listCalls = 0;
  const list = () => {
    listCalls += 1;
    return listCalls === 1 ? old.promise : next.promise;
  };
  const api = createHistoryViewReader({
    list, outline: list,
    hydrate: async (_sid, wanted) => source.filter((entry) => wanted.includes(entry.id)),
    revision: async () => 'stable',
    anchor: async (_sid, id) => source.find((entry) => entry.id === id),
    running: () => false,
  });
  const reader = { page: api.page };
  const pending = readHostHistoryView(reader, 'task', '2', { lazyDetails: true });
  while (listCalls < 1) await new Promise((resolve) => setImmediate(resolve));
  const retry = readHostHistoryView(reader, 'task', '2', { lazyDetails: true, retryPending: true });
  next.resolve([source[1]]);
  old.resolve([source[0]]);
  const [stale, fresh] = await Promise.all([pending, retry]);
  assert.equal(listCalls, 2);
  assert.deepEqual(ids(fresh), ['1']);
  assert.deepEqual(ids(stale), ['0']);
  assert.deepEqual(ids(await readHostHistoryView(reader, 'task', '2', { lazyDetails: true })), ['1']);
});

test('Host history pages through a single turn that outgrows the scan budget', async () => {
  const source = [row(0)];
  while (source.length < 13000) source.push(row(source.length, source.length % 30 === 0 ? 'assistant' : 'thinking'));
  const list = async (_sid, { before, limit }) => {
    const end = before ? Number(before) : source.length;
    return source.slice(Math.max(0, end - limit), end).reverse();
  };
  const reader = createHistoryViewReader({
    list, outline: list,
    hydrate: async (_sid, wanted) => wanted.map((id) => source[Number(id)]),
    anchor: async (_sid, id) => source[Number(id)],
    running: () => true,
  });
  const covered = [];
  let before;
  do {
    const page = await readHostHistoryView(reader, 'task', before, { lazyDetails: true });
    covered.unshift(...historyViewLeaves(page.items).flatMap((item) => item.type === 'messages'
      ? item.messages.map((entry) => Number(entry.id))
      : source.slice(Number(item.summary.firstMessageId), Number(item.summary.lastMessageId) + 1).map((entry) => Number(entry.id))));
    assert.ok(page.nextCursor === null || Number(page.nextCursor) < Number(before ?? source.length));
    before = page.nextCursor ?? undefined;
  } while (before);
  assert.deepEqual(covered, source.map((entry) => Number(entry.id)));
});
