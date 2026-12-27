import { describe, expect, it, vi } from 'vitest';
import type { GroupChatAgentService } from '../../maker-ipc/chatServerAgentTools.js';
import { createGroupReplyFollows, GROUP_REPLY_FOLLOW_MAX_RECORDS, type GroupReplyFollowPort, type GroupReplyFollowRecord } from '../../maker-ipc/groupReplyFollows.js';
import { createGroupChatToolCallbacks } from '../groupChatToolCallbacks.js';

function harness(port: GroupReplyFollowPort | undefined, sent: Record<string, unknown> = {}) {
  const sendMessage = vi.fn(async () => ({
    ok: true as const, group_id: 'group-1', group_name: 'xd-payroll', message_id: 'question-1', seq: '42',
    author_actor_id: 'actor-self', ...sent,
  }));
  const service = { sendMessage, defaultGroupForSession: () => undefined } as unknown as GroupChatAgentService;
  const callbacks = createGroupChatToolCallbacks({
    getService: () => service,
    withAccountDataAccess: async (_sessionId, operation) => operation(async () => undefined),
    ...(port ? { replyFollows: port } : {}),
  });
  return { callbacks, sendMessage };
}

function port(refusal: string | null = null) {
  const start = vi.fn(() => ({ until: '2026-12-24T00:00:00.000Z', maxDeliveries: 5 }));
  const release = vi.fn();
  return { reserve: vi.fn(async () => refusal ?? { start, release }), start, release };
}

describe('send_group_message follow_replies', () => {
  it('starts following the sent message for the calling task', async () => {
    const follows = port();
    const h = harness(follows);
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'A or B?', followReplies: true });
    expect(result).toMatchObject({
      ok: true,
      message_id: 'question-1',
      follow_replies: { status: 'following', until: '2026-12-24T00:00:00.000Z', max_deliveries: 5 },
    });
    expect(follows.start).toHaveBeenCalledWith({
      sessionId: 'task-1', groupId: 'group-1', groupName: 'xd-payroll', questionMessageId: 'question-1',
      askerActorId: 'actor-self', seq: '42',
    });
    expect(h.sendMessage).toHaveBeenCalledWith(expect.not.objectContaining({ followReplies: true }));
  });

  it('reserves the last slot before sending and releases it if the send fails', async () => {
    const now = Date.now();
    let records: GroupReplyFollowRecord[] = Array.from({ length: GROUP_REPLY_FOLLOW_MAX_RECORDS - 1 }, (_, i) => ({
      sessionId: `task-${i}`, groupId: 'other', groupName: 'Other', questionMessageId: `original-${i}`,
      askerActorId: 'self', threadSeq: '1', mainSeq: '1', deliveries: 0, createdAt: now, expiresAt: now + 60_000,
    }));
    const follows = createGroupReplyFollows({
      load: () => records,
      save: next => { records = next; },
      readMessages: vi.fn(),
      deliver: vi.fn(),
      current: () => true,
    });
    const h = harness({ reserve: async () => follows.reserve() });
    const sending = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    h.sendMessage.mockImplementationOnce(async () => {
      sending.resolve();
      await finish.promise;
      throw new Error('Send failed');
    });
    const input = { callerSessionId: 'task-a', groupId: 'group-1', text: 'A or B?', followReplies: true };
    try {
      const first = h.callbacks.sendMessage(input);
      await sending.promise;
      const concurrent = await h.callbacks.sendMessage({ ...input, callerSessionId: 'task-b' });
      expect(concurrent).toMatchObject({ ok: false, errorCode: 'FOLLOW_REPLIES_UNAVAILABLE', message: expect.stringContaining('消息未发送') });
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
      finish.resolve();
      expect(await first).toMatchObject({ ok: false });
      expect(await h.callbacks.sendMessage(input)).toMatchObject({ ok: true, follow_replies: { status: 'following' } });
      expect(records).toHaveLength(GROUP_REPLY_FOLLOW_MAX_RECORDS);
      expect(await h.callbacks.sendMessage(input)).toMatchObject({ ok: false, errorCode: 'FOLLOW_REPLIES_UNAVAILABLE' });
      expect(h.sendMessage).toHaveBeenCalledTimes(2);
      expect(await h.callbacks.sendMessage({ ...input, followReplies: false })).toMatchObject({ ok: true });
      expect(h.sendMessage).toHaveBeenCalledTimes(3);
    } finally {
      finish.resolve();
      follows.dispose();
    }
  });

  it('releases the slot when the receipt cannot identify the sent question', async () => {
    const follows = port();
    const h = harness(follows, { message_id: null });
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'A or B?', followReplies: true });
    expect(result).toMatchObject({ ok: true, follow_replies: { status: 'unavailable' } });
    expect(follows.start).not.toHaveBeenCalled();
    expect(follows.release).toHaveBeenCalledOnce();
  });

  it('does not send when the task cannot follow replies', async () => {
    const follows = port('只有本机进行中的普通任务可以跟进群回复。');
    const h = harness(follows);
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'A or B?', followReplies: true });
    expect(result).toMatchObject({ ok: false, errorCode: 'FOLLOW_REPLIES_UNAVAILABLE' });
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(follows.start).not.toHaveBeenCalled();
  });

  it('does not send when the host has no follow-up support', async () => {
    const h = harness(undefined);
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'A or B?', followReplies: true });
    expect(result).toMatchObject({ ok: false, errorCode: 'FOLLOW_REPLIES_UNAVAILABLE' });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('reports a sent message without following when registration fails', async () => {
    const follows = port();
    follows.start.mockImplementation(() => { throw new Error('GROUP_REPLY_FOLLOW_UNAVAILABLE'); });
    const h = harness(follows);
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'A or B?', followReplies: true });
    expect(result).toMatchObject({ ok: true, message_id: 'question-1', follow_replies: { status: 'unavailable' } });
    expect(follows.release).toHaveBeenCalledOnce();
  });

  it('leaves ordinary sends untouched', async () => {
    const follows = port();
    const h = harness(follows);
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'hello' });
    expect(result).not.toHaveProperty('follow_replies');
    expect(follows.reserve).not.toHaveBeenCalled();
  });
});
