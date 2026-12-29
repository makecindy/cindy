import { expect, it, vi } from 'vitest';
import { createConversationListState } from '../chatConversationList';
const id = '00000000-0000-4000-8000-000000000001';

it('starts a fresh scan after an older in-flight read when an event cursor resets', async () => {
  const list = createConversationListState();
  let finish!: (value: unknown) => void;
  const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue([{ conversationId: id, hidden: true, revision: 2 }]);
  const initial = list.sync(request);
  const reset = list.resync(request);
  finish([{ conversationId: id, hidden: false, revision: 1 }]);
  await Promise.all([initial, reset]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(list.hidden(id)).toBe(true);
});

it('shares concurrent reads and avoids full-page downloads until an explicit reconnect', async () => {
  const list = createConversationListState();
  let resolve!: (value: unknown) => void;
  const request = vi.fn().mockImplementation(() => new Promise(done => { resolve = done; }));
  const first = list.ensureSynced(request);
  const concurrent = list.sync(request);
  expect(request).toHaveBeenCalledTimes(1);
  resolve([]); await Promise.all([first, concurrent]);
  await list.ensureSynced(request);
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValue([{ conversationId: id, hidden: true, revision: 1 }]);
  await list.sync(request);
  expect(request).toHaveBeenCalledTimes(2);
  expect(list.hidden(id)).toBe(true);
});

it('retries a failed reconnect before allowing an ordinary refresh to trust the cache', async () => {
  const list = createConversationListState();
  const request = vi.fn().mockResolvedValue([]);
  await list.ensureSynced(request);
  request.mockRejectedValueOnce(new Error('offline'));
  await expect(list.sync(request)).rejects.toThrow('offline');
  request.mockResolvedValue([{ conversationId: id, hidden: true, revision: 2 }]);
  await list.ensureSynced(request);
  expect(request).toHaveBeenCalledTimes(3);
  expect(list.hidden(id)).toBe(true);
});

it('keeps newer account events over a delayed startup/reconnect page', async () => {
  const list = createConversationListState();
  let resolve!: (value: unknown) => void;
  const reading = list.sync(vi.fn().mockImplementation(() => new Promise(done => { resolve = done; })));
  list.merge({ conversationId: id, hidden: true, revision: 3 });
  resolve([{ conversationId: id, hidden: false, revision: 2 }]);
  await reading;
  expect(list.hidden(id)).toBe(true);
  list.merge({ conversationId: id, hidden: false, revision: 4 });
  expect(list.hidden(id)).toBe(false);
});

it('does not hide on failed writes, then retries with the authoritative revision', async () => {
  const list = createConversationListState();
  const request = vi.fn().mockImplementation(async (_path, method) => {
    if (method === 'POST') throw new Error('REVISION_CONFLICT');
    return [{ conversationId: id, hidden: false, revision: 2 }];
  });
  await expect(list.setHidden(request, id, true, 'operation-one')).rejects.toThrow('REVISION_CONFLICT');
  expect(list.hidden(id)).toBe(false);
  expect(request).toHaveBeenLastCalledWith(`/conversations/${id}/list-state`, 'POST', { operationId: 'operation-one', hidden: true, expectedRevision: 2 });
  request.mockImplementation(async (_path, method) => method === 'POST'
    ? { conversationId: id, hidden: true, revision: 3 } : [{ conversationId: id, hidden: false, revision: 2 }]);
  await list.setHidden(request, id, true, 'operation-two');
  expect(list.hidden(id)).toBe(true);
  request.mockClear();
  await list.setHidden(request, id, true, 'operation-three');
  expect(request.mock.calls.every(call => call[1] !== 'POST')).toBe(true);
});

it('isolates accounts, validates write replies and can hide without any room snapshot', async () => {
  const first = createConversationListState();
  const second = createConversationListState();
  const request = vi.fn().mockImplementation(async (_path, method) => method === 'POST' ? { conversationId: id, hidden: true, revision: 1 } : []);
  await first.setHidden(request, id, true, 'operation-one');
  expect(first.hidden(id)).toBe(true);
  expect(second.hidden(id)).toBe(false);
  expect(request.mock.calls.map(call => call[0])).toEqual(['/conversation-list-state?limit=100', `/conversations/${id}/list-state`]);
  await expect(second.setHidden(vi.fn().mockImplementation(async (_path, method) => method === 'POST' ? {} : []), id, true, 'operation-two')).rejects.toThrow('INVALID_CHAT_LIST_STATE');
  expect(second.hidden(id)).toBe(false);
});

it('returns immediately from ensureSynced while a forced refresh is in flight, and invalidates if that refresh fails', async () => {
  const list = createConversationListState();
  const request = vi.fn().mockResolvedValueOnce([]);
  await list.ensureSynced(request);
  let rejectForced!: (error: Error) => void;
  request.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectForced = reject; }));
  const forced = list.sync(request, true);
  await list.ensureSynced(request);
  expect(request).toHaveBeenCalledTimes(2);
  rejectForced(new Error('network_stall'));
  await expect(forced).rejects.toThrow('network_stall');
  request.mockResolvedValueOnce([{ conversationId: id, hidden: true, revision: 3 }]);
  await list.ensureSynced(request);
  expect(request).toHaveBeenCalledTimes(3);
  expect(list.hidden(id)).toBe(true);
});

const hiddenRoom = { id, name: 'Project group', kind: 'group', state: 'joined', archived: false, list_hidden: true, list_revision: 2 };
const recoveryPath = '/conversations?limit=100&includeHidden=true';

it('lists currently joined personally hidden groups including dissolved rooms and skips plain archived and stale projections', async () => {
  const list = createConversationListState();
  const nextId = (n: number) => id.slice(0, -1) + n;
  const request = vi.fn().mockResolvedValue([
    hiddenRoom,
    { ...hiddenRoom, id: nextId(2), state: 'invited' },
    { ...hiddenRoom, id: nextId(3), kind: 'direct' },
    { ...hiddenRoom, id: nextId(4), archived: true },
    { ...hiddenRoom, id: nextId(5), dissolved_at: '2026-12-08T00:00:00Z' },
    { ...hiddenRoom, id: nextId(6) },
  ]);
  list.merge({ conversationId: nextId(6), hidden: false, revision: 3 });
  expect(await list.listHiddenGroups(request)).toEqual([
    { id, name: 'Project group', revision: 2 },
    { id: nextId(5), name: 'Project group', revision: 2, dissolvedAt: '2026-12-08T00:00:00Z' },
  ]);
  expect(request).toHaveBeenCalledExactlyOnceWith(recoveryPath);
  expect(list.hidden(nextId(6))).toBe(false);
});

it.each([false, true])('lists and restores the latest hide when the older room reports list_hidden=%s', async list_hidden => {
  const list = createConversationListState();
  list.merge({ conversationId: id, hidden: true, revision: 3 });
  const request = vi.fn().mockResolvedValueOnce([{ ...hiddenRoom, list_hidden }])
    .mockResolvedValueOnce([{ ...hiddenRoom, list_hidden }])
    .mockResolvedValueOnce({ conversationId: id, hidden: false, revision: 4 });
  expect(await list.listHiddenGroups(request)).toEqual([{ id, name: hiddenRoom.name, revision: 3 }]);
  await list.restoreHiddenGroup(request, id, 3, 'restore');
  expect(request.mock.calls).toEqual([[recoveryPath], [recoveryPath], [`/conversations/${id}/list-state`, 'POST', {
    operationId: 'restore', hidden: false, expectedRevision: 3,
  }]]);
  expect(list.hidden(id)).toBe(false);
});

it('does not restore a subsequent hide or trust conflicting visibility at the same revision', async () => {
  const list = createConversationListState();
  const request = vi.fn().mockResolvedValue([{ ...hiddenRoom, list_hidden: false }]);
  list.merge({ conversationId: id, hidden: true, revision: 2 });
  expect(await list.listHiddenGroups(request)).toEqual([]);
  await expect(list.restoreHiddenGroup(request, id, 2, 'ambiguous')).rejects.toThrow('REVISION_CONFLICT');
  list.merge({ conversationId: id, hidden: true, revision: 4 });
  await expect(list.restoreHiddenGroup(request, id, 2, 'stale')).rejects.toThrow('REVISION_CONFLICT');
  expect(request.mock.calls).toEqual([[recoveryPath], [recoveryPath], [recoveryPath]]);
});

it('refreshes membership and rejects a stale visibility revision before submitting restoration', async () => {
  const list = createConversationListState();
  const request = vi.fn()
    .mockResolvedValueOnce([{ ...hiddenRoom, state: 'left' }])
    .mockResolvedValueOnce([{ ...hiddenRoom, list_revision: 4 }])
    .mockResolvedValueOnce([{ ...hiddenRoom, list_revision: 4 }])
    .mockRejectedValueOnce(new Error('REVISION_CONFLICT'))
    .mockResolvedValueOnce([{ ...hiddenRoom, list_revision: 6 }])
    .mockResolvedValueOnce({ conversationId: id, hidden: false, revision: 7 });
  await expect(list.restoreHiddenGroup(request, id, 2, 'left-group')).rejects.toThrow('CONVERSATION_NOT_FOUND');
  await expect(list.restoreHiddenGroup(request, id, 2, 'stale-entry')).rejects.toThrow('REVISION_CONFLICT');
  expect(request.mock.calls).toEqual([[recoveryPath], [recoveryPath]]);
  await expect(list.restoreHiddenGroup(request, id, 4, 'conflict')).rejects.toThrow('REVISION_CONFLICT');
  expect(list.hidden(id)).toBe(true);
  await list.restoreHiddenGroup(request, id, 6, 'retry');
  expect(request).toHaveBeenLastCalledWith('/conversations/' + id + '/list-state', 'POST', {
    operationId: 'retry', hidden: false, expectedRevision: 6,
  });
  list.merge({ conversationId: id, hidden: true, revision: 6 });
  expect(list.hidden(id)).toBe(false);
});
