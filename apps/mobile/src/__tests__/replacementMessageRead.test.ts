import { beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { readReplacementCoveringSends, syncSessionMessageWindow } from '@/session/sessionMessageWindowSync';
import type { MessagePageRetryResult } from '@/session/messagePaging';
import type { RemoteMessage, RemoteSession } from '@/session/types';

vi.mock('@/session/remoteHistoryDiskCache', () => ({ clearHistoryDisk: async () => {} }));
vi.mock('@/session/messageCacheStorage', () => ({
  messageCacheStorage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
}));

const session = { id: 's1', updatedAt: '2026-01-01T00:00:00.000Z' } as RemoteSession;
const row = (id: string, second: number, role: RemoteMessage['role'] = 'user'): RemoteMessage => ({
  id, clientId: id, sessionId: 's1', role, content: id, toolUseId: null, agentMeta: null,
  createdAt: `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`,
});
const ids = () => remoteSessionStore.getMessages('s1').map((item) => item.id);
const push = (item: RemoteMessage) => remoteSessionStore.applyRemotePush(
  'device-1', 'local-db:messages:created', { sessionId: 's1', message: item },
);
const drop = (id: string) => remoteSessionStore.applyRemotePush(
  'device-1', 'local-db:messages:deleted', { sessionId: 's1', clientId: id },
);

function hostReads(...reads: Array<{ rows: RemoteMessage[]; during?: () => void }>) {
  return vi.fn(async (): Promise<MessagePageRetryResult> => {
    const next = reads.shift();
    if (!next) throw new Error('unexpected read');
    next.during?.();
    return { messages: next.rows, limit: 20, reducedByPayloadTooLarge: false };
  });
}

async function replaceWindow(read: () => Promise<MessagePageRetryResult>, isCurrent = () => true) {
  const baseline = remoteSessionStore.getMessages('s1');
  const replacement = remoteSessionStore.trackMessageReplacement('device-1', 's1');
  await syncSessionMessageWindow({
    isReopen: false,
    storedSession: session,
    readMetadata: async () => session,
    readLatest: () => readReplacementCoveringSends({
      baseline, storedRows: () => remoteSessionStore.getMessages('s1'), isCurrent,
      read: () => {
        replacement.begin();
        return read();
      },
    }),
    isCurrent,
    isWindowSynced: () => false,
    commitMessages: (page) => remoteSessionStore.setMessages('s1', replacement.reconcile(page.messages)),
    commit: () => undefined,
  }).finally(() => replacement.release());
}

beforeEach(() => {
  remoteSessionStore.clear();
});

describe('full window replacement racing a send confirmation', () => {
  it.each([1, 2, 3])('excludes explicit host deletions during read %i without another request', async (count) => {
    const base = [row('keep', 1), { ...row('server', 2), clientId: 'client' }];
    remoteSessionStore.setMessages('s1', base);
    const sent = [row('first', 4), row('second', 5)];
    const read = hostReads(...Array.from({ length: count }, (_, index) => ({
      rows: [...base, { ...row('unseen', 3, 'assistant'), clientId: 'other' }, ...sent.slice(0, index)],
      during: () => {
        if (index + 1 < count) push(sent[index]!);
        else remoteSessionStore.applyRemotePush('device-1', 'local-db:messages:deleted', {
          sessionId: 's1', clientIds: ['client', 'unseen'],
        });
      },
    })));
    await replaceWindow(read);
    expect(ids()).toEqual(['keep', ...sent.slice(0, count - 1).map(item => item.id)]);
    expect(read).toHaveBeenCalledTimes(count);
  });

  it('preserves a later creation reusing the deleted key instead of the stale snapshot', async () => {
    const old = row('same', 2);
    const newer = { ...row('same', 4), content: 'new' };
    remoteSessionStore.setMessages('s1', [old]);
    const read = hostReads({ rows: [old], during: () => { drop('same'); push(newer); } });
    await replaceWindow(read);
    expect(remoteSessionStore.getMessages('s1')).toEqual([newer]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('ignores ordinary eviction and delete events for other devices and tasks', async () => {
    const rows = [row('a', 1), row('b', 2), row('c', 3)];
    remoteSessionStore.setMessages('s1', rows);
    await replaceWindow(hostReads({ rows, during: () => {
      remoteSessionStore.setMessages('s1', []);
      remoteSessionStore.applyRemotePush('device-2', 'local-db:messages:deleted', { sessionId: 's1', clientId: 'b' });
      remoteSessionStore.applyRemotePush('device-1', 'local-db:messages:deleted', { sessionId: 's2', clientId: 'c' });
    } }));
    expect(ids()).toEqual(['a', 'b', 'c']);
  });

  it('accepts a reused key in a fresh host read started after the deletion', async () => {
    const newer = { ...row('new-id', 4), clientId: 'same' };
    const read = hostReads(
      { rows: [row('same', 1)], during: () => { drop('same'); push(row('sent', 2)); } },
      { rows: [row('sent', 2), newer] },
    );
    await replaceWindow(read);
    expect(ids()).toEqual(['sent', 'new-id']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps a new server id for the same client but respects a second delete', async () => {
    const newer = { ...row('new-id', 4), clientId: 'same' };
    await replaceWindow(hostReads({ rows: [row('same', 1)], during: () => { drop('same'); push(newer); } }));
    expect(ids()).toEqual(['new-id']);
    await replaceWindow(hostReads({ rows: [newer], during: () => {
      drop('same');
      push(newer);
      drop('same');
      remoteSessionStore.hydrateMessagesIfEmpty('s1', [newer]);
    } }));
    expect(ids()).toEqual([]);
  });

  it('drops deletion state when an old replacement fails or loses authority', async () => {
    const rows = [row('same', 2)];
    await expect(replaceWindow(async () => { drop('same'); throw new Error('failed'); })).rejects.toThrow('failed');
    let current = true;
    await replaceWindow(hostReads({ rows, during: () => { drop('same'); current = false; } }), () => current);
    expect(ids()).toEqual([]);
    await replaceWindow(hostReads({ rows }));
    expect(ids()).toEqual(['same']);
  });

  it('isolates overlapping reads through commit and forgets released and cleared reads', () => {
    const rows = [row('first', 1), row('second', 2)];
    const first = remoteSessionStore.trackMessageReplacement('device-1', 's1');
    const second = remoteSessionStore.trackMessageReplacement('device-1', 's1');
    first.begin();
    drop('first');
    second.begin();
    remoteSessionStore.removeMessages('s1', ['second'], 'device-1');
    expect(first.reconcile(rows)).toEqual([]);
    expect(second.reconcile(rows)).toEqual([rows[0]]);
    first.release();
    drop('first');
    expect(first.reconcile(rows)).toBe(rows);
    expect(second.reconcile(rows)).toEqual([]);
    remoteSessionStore.clear();
    expect(second.reconcile(rows)).toBe(rows);
    second.release();
  });

  it('reads again so a confirmation newer than the snapshot survives', async () => {
    remoteSessionStore.setMessages('s1', [row('a', 1)]);
    const read = hostReads(
      { rows: [row('a', 1)], during: () => push(row('sent', 3)) },
      { rows: [row('a', 1), row('sent', 3)] },
    );
    await replaceWindow(read);
    expect(ids()).toEqual(['a', 'sent']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('covers the first message of an empty task and several sends in a row', async () => {
    const read = hostReads(
      { rows: [], during: () => push(row('first', 2)) },
      { rows: [row('first', 2)], during: () => push(row('second', 3)) },
      { rows: [row('first', 2), row('second', 3)] },
    );
    await replaceWindow(read);
    expect(ids()).toEqual(['first', 'second']);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('follows the host when the new row was rewound without a delete push', async () => {
    remoteSessionStore.setMessages('s1', [row('a', 1)]);
    await replaceWindow(hostReads(
      { rows: [row('a', 1)], during: () => push(row('rewound', 3)) },
      { rows: [row('a', 1)] },
    ));
    expect(ids()).toEqual(['a']);
  });

  it('does not revive rows hydrated from cache that the host no longer has', async () => {
    const read = hostReads(
      { rows: [row('a', 1)], during: () => remoteSessionStore.hydrateMessagesIfEmpty('s1', [row('a', 1), row('gone', 3)]) },
      { rows: [row('a', 1)] },
    );
    await replaceWindow(read);
    expect(ids()).toEqual(['a']);
  });

  it('reads once when the confirmed row is deleted before the snapshot lands', async () => {
    remoteSessionStore.setMessages('s1', [row('a', 1)]);
    const read = hostReads({ rows: [row('a', 1)], during: () => { push(row('sent', 3)); drop('sent'); } });
    await replaceWindow(read);
    expect(ids()).toEqual(['a']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads once when the snapshot already holds the row under another id', async () => {
    const read = hostReads({
      rows: [{ ...row('server', 3), clientId: 'sent' }],
      during: () => push({ ...row('local', 3), clientId: 'sent' }),
    });
    await replaceWindow(read);
    expect(ids()).toEqual(['server']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads once when only reply rows arrive or old rows are removed by the host', async () => {
    remoteSessionStore.setMessages('s1', [row('a', 1), row('gone', 2)]);
    const read = hostReads({ rows: [row('a', 1)], during: () => push(row('reply', 3, 'assistant')) });
    await replaceWindow(read);
    expect(ids()).toEqual(['a']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('stops after two extra reads', async () => {
    const read = hostReads(
      { rows: [], during: () => push(row('one', 1)) },
      { rows: [row('one', 1)], during: () => push(row('two', 2)) },
      { rows: [row('one', 1), row('two', 2)], during: () => push(row('three', 3)) },
    );
    await replaceWindow(read);
    expect(read).toHaveBeenCalledTimes(3);
    expect(ids()).toEqual(['one', 'two']);
  });

  it('neither reads again nor commits once the task is no longer current', async () => {
    let current = true;
    const read = hostReads({ rows: [], during: () => { push(row('sent', 3)); current = false; } });
    await replaceWindow(read, () => current);
    expect(read).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(['sent']);
  });
});
