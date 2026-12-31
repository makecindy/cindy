import { afterEach, expect, it, vi } from 'vitest';
import { createChatMessageNotifications, selectChatAttentionMessage, type ChatNotificationMessage } from '../chatMessageNotifications.js';

afterEach(() => vi.useRealTimers());

it('selects an unread mention first and falls back to ordinary unread after its read position advances', () => {
  const ordinary = message('ordinary', { seq: '9007199254740995' });
  const mention = message('mention', { threadRootId: 'topic', mentions: ['me'] });
  const snapshot = { room: { name: 'Team' }, messages: [ordinary, mention], reads: [
    { thread_key: 'main', read_seq: '0', muted: false }, { thread_key: 'topic', read_seq: '0', muted: false },
  ] };
  expect(selectChatAttentionMessage(snapshot, 'me')).toBe(mention);
  snapshot.reads[1].read_seq = mention.seq;
  expect(selectChatAttentionMessage(snapshot, 'me')).toBe(ordinary);
  snapshot.reads[1].read_seq = '0'; snapshot.reads[1].muted = true;
  expect(selectChatAttentionMessage(snapshot, 'me')).toBe(ordinary);
  snapshot.reads[0].muted = true;
  expect(selectChatAttentionMessage(snapshot, 'me')).toBeNull();
});
const message = (id: string, extra: Partial<ChatNotificationMessage> = {}): ChatNotificationMessage => ({
  id, seq: '9007199254740993', authorId: id, deleted: false, threadRootId: null, ...extra,
});
function fixture(messages: ChatNotificationMessage[]) {
  const snapshot = { room: { name: 'Team' }, messages,
    reads: [{ thread_key: 'main', read_seq: '0', muted: false, following: false }] };
  const notify = vi.fn();
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me',
    snapshot: async () => snapshot, present: async (_group, m) => ({ senderName: m.authorId, avatar: `avatar:${m.authorId}`, preview: 'Hello' }), notify });
  return { service, snapshot, notify };
}

it('delivers people and companions once, with sender identity and the exact destination', async () => {
  vi.useFakeTimers();
  const f = fixture([message('person'), message('bot')]);
  for (const id of ['person', 'bot', 'person']) f.service.enqueue('room', id);
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify.mock.calls.map(([event]) => event)).toEqual(['person', 'bot'].map(id => ({
    groupId: 'room', groupName: 'Team', messageId: id, senderName: id, avatar: `avatar:${id}`, preview: 'Hello',
  })));
  f.service.enqueue('room', 'person');
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify).toHaveBeenCalledTimes(2);
  f.service.dispose();
});

it('checks current reads and mute after the delay, excluding self, removed and imported messages', async () => {
  vi.useFakeTimers();
  const f = fixture([message('peer'), message('me'), message('deleted', { deleted: true }), message('old', { origin: 'import' })]);
  for (const m of f.snapshot.messages) f.service.enqueue('room', m.id);
  f.snapshot.reads[0]!.read_seq = '9007199254740993';
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify).not.toHaveBeenCalled();
  f.snapshot.messages = [message('later', { seq: '9007199254740994' })];
  f.snapshot.reads[0]!.muted = true;
  f.service.enqueue('room', 'later');
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify).not.toHaveBeenCalled();
  f.service.dispose();
});

it('notifies followed or mentioned threads and cancels queued work on owner disposal', async () => {
  vi.useFakeTimers();
  const f = fixture([message('unfollowed', { threadRootId: 'other' }),
    message('mentioned', { threadRootId: 'other', mentions: ['me'] }), message('followed', { threadRootId: 'topic' })]);
  f.snapshot.reads.push({ thread_key: 'topic', read_seq: '0', muted: false, following: true });
  for (const m of f.snapshot.messages) f.service.enqueue('room', m.id);
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify.mock.calls.map(([event]) => [event.messageId, event.threadRootId])).toEqual([['mentioned', 'other'], ['followed', 'topic']]);
  f.snapshot.messages.push(message('pending'));
  f.service.enqueue('room', 'pending'); f.service.dispose();
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify).toHaveBeenCalledTimes(2);
});

it('recovers a transient snapshot failure and fetches an event outside the latest snapshot window', async () => {
  vi.useFakeTimers();
  const notify = vi.fn();
  const snapshot = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
    room: { name: 'Team' }, messages: [], reads: [{ thread_key: 'main', read_seq: '0' }],
  });
  const fetchMessage = vi.fn(async () => message('older'));
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me', snapshot,
    message: fetchMessage, present: async () => ({ senderName: 'Peer', avatar: '', preview: 'Hello' }), notify });
  service.enqueue('room', 'older');
  await vi.advanceTimersByTimeAsync(1200);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetchMessage).toHaveBeenCalledWith('room', 'older');
  expect(notify).toHaveBeenCalledOnce();
  service.enqueue('room', 'older');
  await vi.advanceTimersByTimeAsync(3000);
  expect(notify).toHaveBeenCalledOnce();
  service.dispose();
});

it('rechecks read state when the room changes during notification presentation', async () => {
  vi.useFakeTimers();
  let revision = 0;
  const snapshot = { room: { name: 'Team' }, messages: [message('peer')],
    reads: [{ thread_key: 'main', read_seq: '0' }] };
  let finishPresentation!: () => void;
  const notify = vi.fn();
  const present = vi.fn(() => new Promise<{ senderName: string; avatar: string; preview: string }>(resolve => {
    finishPresentation = () => resolve({ senderName: 'Peer', avatar: '', preview: 'Hello' });
  }));
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me',
    revision: () => revision, snapshot: async () => snapshot, present, notify });
  service.enqueue('room', 'peer');
  await vi.advanceTimersByTimeAsync(1200);
  expect(present).toHaveBeenCalledOnce();
  snapshot.reads[0].read_seq = snapshot.messages[0].seq;
  revision++;
  finishPresentation();
  await vi.advanceTimersByTimeAsync(3000);
  expect(notify).not.toHaveBeenCalled();
  expect(present).toHaveBeenCalledOnce();
  service.dispose();
});

it('notifies once when a second flush overlaps presentation of the same message', async () => {
  vi.useFakeTimers();
  const snapshot = { room: { name: 'Team' }, messages: [message('peer')],
    reads: [{ thread_key: 'main', read_seq: '0' }] };
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  let presentations = 0;
  const present = vi.fn(() => new Promise<{ senderName: string; avatar: string; preview: string }>(resolve => {
    const finish = () => resolve({ senderName: 'Peer', avatar: '', preview: 'Hello' });
    if (presentations++ === 0) releaseFirst = finish;
    else releaseSecond = finish;
  }));
  const notify = vi.fn();
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me',
    revision: () => 1, snapshot: async () => snapshot, present, notify });
  service.enqueue('room', 'peer');
  const firstFlush = vi.advanceTimersByTimeAsync(1200);
  await vi.waitFor(() => expect(present).toHaveBeenCalledOnce());
  const first = present.mock.results[0]!.value as Promise<unknown>;
  service.enqueue('room', 'peer');
  const secondFlush = vi.advanceTimersByTimeAsync(1200);
  await vi.waitFor(() => expect(present).toHaveBeenCalledTimes(2));
  releaseFirst();
  await first;
  releaseSecond();
  await Promise.all([firstFlush, secondFlush]);
  expect(notify).toHaveBeenCalledOnce();
  service.dispose();
});

it.each([
  { defaultScope: undefined, override: 'mentions' },
  { defaultScope: 'mentions', override: null },
] as const)('filters a mentions-only burst for both alerts and the island projection: %j', async ({ defaultScope, override }) => {
  vi.useFakeTimers();
  const ordinary = message('ordinary', { seq: '9007199254740994' });
  const snapshot = { room: { name: 'Team', kind: 'group', default_notification_scope: defaultScope }, messages: [ordinary, message('mention', { mentions: ['me'] }), message('my-bot', { mentions: ['bot-owned-by-me'] })],
    reads: [{ thread_key: 'main', read_seq: '0', notification_scope: override }] };
  const read = vi.fn(async () => snapshot), notify = vi.fn();
  const present = vi.fn(async () => ({ senderName: 'Peer', avatar: '', preview: 'Hello' }));
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me', snapshot: read, present, notify });
  for (const m of snapshot.messages) service.enqueue('room', m.id);
  await vi.advanceTimersByTimeAsync(1200);
  expect(read).toHaveBeenCalledOnce();
  expect(present).toHaveBeenCalledOnce();
  expect(notify.mock.calls.map(([event]) => event.messageId)).toEqual(['mention']);
  expect(selectChatAttentionMessage({ ...snapshot, messages: [ordinary] }, 'me')).toBeNull();
  expect(selectChatAttentionMessage(snapshot, 'me')?.id).toBe('mention');
  expect(selectChatAttentionMessage({ ...snapshot, room: { ...snapshot.room, kind: 'direct' }, messages: [ordinary] }, 'me')).toBe(ordinary);
  service.enqueue('room', ordinary.id);
  await vi.advanceTimersByTimeAsync(1200);
  expect(read).toHaveBeenCalledOnce();
  service.dispose();
});

it('keeps an unread mention ahead of a newer individually read mention on the island', () => {
  const unread = message('unread', { mentions: ['me'] });
  const read = message('read', { seq: '9007199254740994', mentions: ['me'] });
  const snapshot = { room: { name: 'Team' }, messages: [read, unread], mentionReadIds: [read.id], reads: [] };
  expect(selectChatAttentionMessage(snapshot, 'me')).toBe(unread);
  expect(selectChatAttentionMessage({ ...snapshot, messages: [read] }, 'me')).toBe(read);
});

it('drops an individually read mention in an unfollowed thread from the island', () => {
  const reply = message('reply', { threadRootId: 'topic', mentions: ['me'] });
  const snapshot = { room: { name: 'Team' }, messages: [reply], mentionReadIds: [reply.id], reads: [] };
  expect(selectChatAttentionMessage(snapshot, 'me')).toBeNull();
});

it('checks individual mention receipts before delivering queued mentions-only alerts', async () => {
  vi.useFakeTimers();
  const mention = message('mention', { mentions: ['me'] });
  const f = fixture([mention]);
  f.service.enqueue('room', mention.id);
  Object.assign(f.snapshot, { room: { name: 'Team', default_notification_scope: 'mentions' }, mentionReadIds: [mention.id] });
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.notify).not.toHaveBeenCalled();
  f.service.dispose();
});

it.each([
  { name: 'every waiting message is known to be quiet', cached: { ids: ['quiet', 'other'] }, queued: ['quiet', 'other'], reads: 0, notified: [] },
  { name: 'personal settings are missing', cached: { ids: ['quiet'], withoutReads: true }, queued: ['quiet'], reads: 1, notified: [] },
  { name: 'the message is not cached yet', cached: { ids: ['other'] }, queued: ['mention'], reads: 1, notified: ['mention'] },
  { name: 'one message in the batch needs an alert', cached: { ids: ['quiet', 'mention', 'other'] }, queued: ['quiet', 'mention', 'other'], reads: 1, notified: ['mention'] },
])('rereads the group before alerting unless the cache settles the whole batch: $name', async ({ cached, queued, reads, notified }) => {
  vi.useFakeTimers();
  const messages = [message('quiet'), message('mention', { mentions: ['me'] }), message('other')];
  const complete = { room: { name: 'Team', kind: 'group', default_notification_scope: 'mentions' as const }, messages,
    reads: [{ thread_key: 'main', read_seq: '0' }] };
  const snapshot = vi.fn(async () => complete), notify = vi.fn();
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me', snapshot, notify,
    cachedSnapshot: () => ({ ...complete, messages: messages.filter(item => cached.ids.includes(item.id)),
      ...('withoutReads' in cached ? { reads: undefined } : {}) }),
    present: async () => ({ senderName: 'Peer', avatar: '', preview: 'Hello' }) });
  for (const id of queued) service.enqueue('room', id);
  await vi.advanceTimersByTimeAsync(1200);
  expect(snapshot).toHaveBeenCalledTimes(reads);
  expect(notify.mock.calls.map(([event]) => event.messageId)).toEqual(notified);
  service.dispose();
});

it('keeps an undecided message for a later read without holding back the rest of the batch', async () => {
  vi.useFakeTimers();
  const messages = ['unclear', 'clear', 'never'].map(id => message(id));
  const complete = { room: { name: 'Team' }, messages, reads: [{ thread_key: 'main', read_seq: '0' }] };
  let settled = false;
  const snapshot = vi.fn(async () => complete), notify = vi.fn();
  const service = createChatMessageNotifications({ current: () => true, selfId: () => 'me', snapshot, notify,
    cachedSnapshot: () => complete,
    shouldAlert: item => item.id === 'clear' || (item.id === 'unclear' && settled) || 'undecided',
    present: async () => ({ senderName: 'Peer', avatar: '', preview: 'Hello' }) });
  const notified = () => notify.mock.calls.map(([event]) => event.messageId);
  for (const item of messages) service.enqueue('room', item.id);
  await vi.advanceTimersByTimeAsync(1200);
  expect(notified()).toEqual(['clear']);
  settled = true;
  await vi.advanceTimersByTimeAsync(3000);
  expect(notified()).toEqual(['clear', 'unclear']);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notified()).toEqual(['clear', 'unclear']);
  expect(snapshot).toHaveBeenCalledTimes(4);
  service.dispose();
});
