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
