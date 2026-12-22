import { beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { readReplacementCoveringSends, syncSessionMessageWindow } from '@/session/sessionMessageWindowSync';
import type { MessagePageRetryResult } from '@/session/messagePaging';
import type { RemoteMessage, RemoteSession } from '@/session/types';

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
  await syncSessionMessageWindow({
    isReopen: false,
    storedSession: session,
    readMetadata: async () => session,
    readLatest: () => readReplacementCoveringSends({
      baseline, storedRows: () => remoteSessionStore.getMessages('s1'), read, isCurrent,
    }),
    isCurrent,
    isWindowSynced: () => false,
    commitMessages: (page) => remoteSessionStore.setMessages('s1', page.messages),
    commit: () => undefined,
  });
}

beforeEach(() => {
  remoteSessionStore.clear();
});

describe('full window replacement racing a send confirmation', () => {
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
