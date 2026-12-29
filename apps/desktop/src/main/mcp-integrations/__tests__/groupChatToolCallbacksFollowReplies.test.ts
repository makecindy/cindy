import { describe, expect, it, vi } from 'vitest';
import type { GroupChatAgentService } from '../../maker-ipc/chatServerAgentTools.js';
import type { GroupReplyFollowPort } from '../../maker-ipc/groupReplyFollows.js';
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

function port(refusal: string | null = null): GroupReplyFollowPort & { start: ReturnType<typeof vi.fn> } {
  return {
    refusal: vi.fn(async () => refusal),
    start: vi.fn(() => ({ until: '2026-12-24T00:00:00.000Z', maxDeliveries: 5 })),
  };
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
  });

  it('leaves ordinary sends untouched', async () => {
    const follows = port();
    const h = harness(follows);
    const result = await h.callbacks.sendMessage({ callerSessionId: 'task-1', groupId: 'group-1', text: 'hello' });
    expect(result).not.toHaveProperty('follow_replies');
    expect(follows.refusal).not.toHaveBeenCalled();
  });

  it('rejects attachment sends without as_teammate or with also_share_to_main before calling service', async () => {
    const replyThread = vi.fn(async () => ({ ok: true as const, message_id: 'reply-1' }));
    const prepareAttachment = vi.fn(async () => ({ ok: true as const, attachment_ref: 'ref-1' }));
    const sendMessage = vi.fn(async () => ({ ok: true as const, message_id: 'msg-1' }));
    const service = {
      sendMessage,
      replyThread,
      prepareAttachment,
      defaultGroupForSession: () => undefined,
    } as unknown as GroupChatAgentService;
    const callbacks = createGroupChatToolCallbacks({
      getService: () => service,
      withAccountDataAccess: async (_sessionId, operation) => operation(async () => undefined),
    });

    expect(await callbacks.sendMessage({
      callerSessionId: 'task-1',
      groupId: 'group-1',
      text: '',
      attachmentRefs: ['ref-1'],
    })).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_REQUIRED' });

    expect(await callbacks.replyThread({
      callerSessionId: 'task-1',
      groupId: 'group-1',
      targetMessageId: '30000000-0000-4000-8000-000000000001',
      text: '',
      attachmentRefs: ['ref-1'],
    })).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_REQUIRED' });

    expect(await callbacks.replyThread({
      callerSessionId: 'task-1',
      groupId: 'group-1',
      targetMessageId: '30000000-0000-4000-8000-000000000001',
      text: '',
      attachmentRefs: ['ref-1'],
      asTeammate: true,
      alsoShareToMain: true,
    })).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

    expect(await callbacks.prepareAttachment!({
      callerSessionId: 'task-1',
      groupId: 'group-1',
      source: { kind: 'workspace', path: 'report.pdf' },
    })).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE' });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(replyThread).not.toHaveBeenCalled();
    expect(prepareAttachment).not.toHaveBeenCalled();
  });
});
