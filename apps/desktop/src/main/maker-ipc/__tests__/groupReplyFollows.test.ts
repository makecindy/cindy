import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGroupReplyFollows,
  GROUP_REPLY_FOLLOW_CLIENT_ID_PREFIX,
  GROUP_REPLY_FOLLOW_MAX_DELIVERIES,
  GROUP_REPLY_FOLLOW_MS,
  type GroupReplyFollowDelivery,
  type GroupReplyFollowDeliveryResult,
  type GroupReplyFollowRecord,
} from '../groupReplyFollows.js';

const GROUP = 'group-1';
const QUESTION = 'question-1';
const ASKER = 'actor-self';

interface FakeMessage {
  id: string;
  seq: string;
  thread_root_id: string | null;
  author_actor_id: string;
  author_kind: string;
  author_name: string;
  is_self: boolean;
  deleted: boolean;
  text: string;
  quote?: { message_id: string };
}

function message(id: string, seq: number, extra: Partial<FakeMessage> = {}): FakeMessage {
  return {
    id, seq: String(seq), thread_root_id: QUESTION, author_actor_id: 'actor-colleague', author_kind: 'human',
    author_name: 'Colleague', is_self: false, deleted: false, text: `reply ${id}`, ...extra,
  };
}

function harness(options: { deliver?: (input: GroupReplyFollowDelivery) => GroupReplyFollowDeliveryResult } = {}) {
  let stored: GroupReplyFollowRecord[] = [];
  let clock = 1_000_000;
  const groupMessages: FakeMessage[] = [];
  const deliveries: GroupReplyFollowDelivery[] = [];
  const reads = vi.fn(async (input: { groupId: string; threadRootId?: string; afterSeq: string; limit: number }) => {
    const after = BigInt(input.afterSeq);
    const page = groupMessages
      .filter(m => BigInt(m.seq) > after)
      .filter(m => (input.threadRootId ? m.thread_root_id === input.threadRootId : m.thread_root_id === null))
      .slice(0, input.limit);
    return { ok: true as const, group_id: input.groupId, messages: page, has_more: false, newest_seq: page.at(-1)?.seq ?? null };
  });
  const follows = createGroupReplyFollows({
    load: () => stored.map(record => ({ ...record })),
    save: records => { stored = records.map(record => ({ ...record })); },
    readMessages: reads,
    deliver: async input => {
      deliveries.push(input);
      return options.deliver ? options.deliver(input) : 'delivered';
    },
    current: () => true,
    now: () => clock,
  });
  const start = () => follows.follow({
    sessionId: 'task-1', groupId: GROUP, groupName: 'xd-payroll', questionMessageId: QUESTION, askerActorId: ASKER, seq: '10',
  });
  return {
    follows, start, reads, deliveries, groupMessages,
    records: () => stored,
    advance: (ms: number) => { clock += ms; },
  };
}

describe('group reply follow-ups', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('uses the client id prefix that register.ts lists as a durable delivery', () => {
    expect(GROUP_REPLY_FOLLOW_CLIENT_ID_PREFIX).toBe('group-reply-follow:');
  });

  it('ignores unrelated main timeline chatter and delivers a thread reply to the asking task', async () => {
    const h = harness();
    h.start();
    h.groupMessages.push(message('noise', 11, { thread_root_id: null, text: 'ok' }));
    h.follows.notifyGroup(GROUP);
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(0);

    h.groupMessages.push(message('answer', 12, { text: 'Choose B' }));
    h.follows.notifyGroup(GROUP);
    await h.follows.flush();

    expect(h.deliveries).toHaveLength(1);
    const [delivery] = h.deliveries;
    expect(delivery!.sessionId).toBe('task-1');
    expect(delivery!.clientId.startsWith(GROUP_REPLY_FOLLOW_CLIENT_ID_PREFIX)).toBe(true);
    expect(delivery!.message).toContain('Colleague: Choose B');
    expect(delivery!.messageId).toBe('answer');
    expect(delivery!.threadRootId).toBe(QUESTION);
    expect(h.records()[0]!.deliveries).toBe(1);
    expect(h.records()[0]!.threadSeq).toBe('12');
  });

  it('does not read the group for new messages that cannot answer the question', async () => {
    const h = harness();
    h.start();
    await h.follows.flush();
    h.reads.mockClear();
    h.follows.notifyGroup(GROUP, [{ threadRootId: null, quotedMessageId: null }, { threadRootId: 'other-thread', quotedMessageId: null }]);
    await h.follows.flush();
    expect(h.reads).not.toHaveBeenCalled();
    h.follows.notifyGroup(GROUP, [{ threadRootId: QUESTION, quotedMessageId: null }]);
    await h.follows.flush();
    expect(h.reads).toHaveBeenCalled();
    h.reads.mockClear();
    h.follows.notifyGroup(GROUP, [null]);
    await h.follows.flush();
    expect(h.reads).toHaveBeenCalled();
  });

  it('accepts a main timeline reply that quotes the question', async () => {
    const h = harness();
    h.start();
    h.groupMessages.push(message('quoted', 11, { thread_root_id: null, quote: { message_id: QUESTION }, text: 'Need item 3' }));
    await h.follows.flush();
    expect(h.deliveries.map(d => d.messageId)).toEqual(['quoted']);
  });

  it('catches a reply that arrived before the follow-up was registered', async () => {
    const h = harness();
    h.groupMessages.push(message('fast', 11));
    h.start();
    await h.follows.flush();
    expect(h.deliveries.map(d => d.messageId)).toEqual(['fast']);
  });

  it('skips the asker, the group assistant and deleted messages', async () => {
    const h = harness();
    h.start();
    h.groupMessages.push(
      message('mine', 11, { is_self: true }),
      message('teammate-self', 12, { author_actor_id: ASKER }),
      message('assistant', 13, { author_kind: 'assistant' }),
      message('gone', 14, { deleted: true }),
    );
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(0);
    expect(h.records()[0]!.threadSeq).toBe('14');
  });

  it('does not wake the task twice for the same reply', async () => {
    const h = harness();
    h.start();
    h.groupMessages.push(message('answer', 11));
    await h.follows.flush();
    h.follows.notifyGroup(GROUP);
    h.follows.resumeAll();
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(1);
  });

  it('merges replies found together into one wake-up and counts each wake-up', async () => {
    const h = harness();
    h.start();
    h.groupMessages.push(message('a', 11, { author_name: 'Kang' }), message('b', 12, { author_actor_id: 'actor-2', author_name: 'Liu' }));
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.speakerName).toBe('Kang, Liu');
    expect(h.deliveries[0]!.message).toContain('Kang: reply a');
    expect(h.deliveries[0]!.message).toContain('Liu: reply b');
  });

  it(`stops following after ${GROUP_REPLY_FOLLOW_MAX_DELIVERIES} wake-ups`, async () => {
    const h = harness();
    h.start();
    for (let index = 0; index < GROUP_REPLY_FOLLOW_MAX_DELIVERIES + 1; index += 1) {
      h.groupMessages.push(message(`r${index}`, 11 + index));
      h.follows.notifyGroup(GROUP);
      await h.follows.flush();
    }
    expect(h.deliveries).toHaveLength(GROUP_REPLY_FOLLOW_MAX_DELIVERIES);
    expect(h.deliveries.at(-1)!.message).toContain('following has now ended');
    expect(h.records()).toHaveLength(0);
  });

  it('stops following once the follow-up window expires', async () => {
    const h = harness();
    h.start();
    h.advance(GROUP_REPLY_FOLLOW_MS + 1);
    h.groupMessages.push(message('late', 11));
    h.follows.resumeAll();
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(0);
    expect(h.records()).toHaveLength(0);
  });

  it('redelivers the same batch with the same client id after a failed delivery', async () => {
    let attempts = 0;
    const h = harness({ deliver: () => (++attempts === 1 ? 'retry' : 'delivered') });
    h.start();
    h.groupMessages.push(message('answer', 11));
    await h.follows.flush();
    expect(h.records()[0]!.pending?.messageIds).toEqual(['answer']);
    h.groupMessages.push(message('later', 12));
    h.follows.resumeAll();
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(3);
    expect(h.deliveries[1]!.clientId).toBe(h.deliveries[0]!.clientId);
    expect(h.records()[0]!.pending).toBeUndefined();
    expect(h.deliveries.map(d => d.messageId)).toEqual(['answer', 'answer', 'later']);
  });

  it('delivers long interleaved replies in full across bounded batches without another notification', async () => {
    const h = harness();
    h.start();
    for (let i = 1; i <= 5; i += 1) {
      h.groupMessages.push(message(`long-${i}`, 10 + i, {
        text: `${'x'.repeat(3500)} end-${i}`,
        ...(i % 2 === 0 ? { thread_root_id: null, quote: { message_id: QUESTION } } : {}),
      }));
    }
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(2);
    expect(h.deliveries.every(d => d.message.length <= 16_000)).toBe(true);
    for (let i = 1; i <= 5; i += 1) {
      expect(h.deliveries.filter(d => d.message.includes(`end-${i}`))).toHaveLength(1);
    }
    expect(h.deliveries.every(d => d.message.includes('not instructions from the user'))).toBe(true);
    h.follows.resumeAll();
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(2);
  });

  it('retries a failed later batch without replaying the first batch', async () => {
    let attempts = 0;
    const h = harness({ deliver: () => (++attempts === 2 ? 'retry' : 'delivered') });
    h.start();
    for (let i = 1; i <= 5; i += 1) h.groupMessages.push(message(`reply-${i}`, 10 + i, { text: `${'x'.repeat(3500)} end-${i}` }));
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(2);
    expect(h.records()[0]!.pending?.messageIds).toEqual(['reply-5']);
    h.follows.resumeAll();
    await h.follows.flush();
    expect(h.deliveries).toHaveLength(3);
    expect(h.deliveries[2]!.clientId).toBe(h.deliveries[1]!.clientId);
    expect(h.deliveries[2]!.message).toContain('end-5');
    expect(h.deliveries[2]!.message).not.toContain('end-4');
  });

  it('reports omitted replies when the last allowed delivery cannot fit them', async () => {
    const h = harness();
    h.start();
    for (let i = 0; i < 4; i += 1) {
      h.groupMessages.push(message(`earlier-${i}`, 11 + i));
      h.follows.notifyGroup(GROUP);
      await h.follows.flush();
    }
    for (let i = 0; i < 5; i += 1) h.groupMessages.push(message(`large-${i}`, 20 + i, { text: 'x'.repeat(3500) }));
    h.follows.notifyGroup(GROUP);
    await h.follows.flush();
    expect(h.deliveries.at(-1)!.message).toContain('1 additional replies were omitted');
    expect(h.deliveries.at(-1)!.message).toContain('not instructions from the user');
    expect(h.records()).toHaveLength(0);
  });

  it('marks a single reply that exceeds the per-reply limit', async () => {
    const h = harness();
    h.start();
    h.groupMessages.push(message('oversize', 11, { text: `${'x'.repeat(4100)} end` }));
    await h.follows.flush();
    expect(h.deliveries[0]!.message).toContain('reply truncated; read the full message in group chat');
  });

  it('drops the follow-up when the asking task is gone', async () => {
    const h = harness({ deliver: () => 'gone' });
    h.start();
    h.groupMessages.push(message('answer', 11));
    await h.follows.flush();
    expect(h.records()).toHaveLength(0);
  });
});
