import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

beforeAll(async () => {
  await loadFeishuSdk();
});

const larkMocks = vi.hoisted(() => {
  const request = vi.fn<(...args: unknown[]) => Promise<{ code: number; data?: { items?: unknown[]; has_more?: boolean } }>>(async () => ({ code: 0 }));
  const list = vi.fn<() => Promise<{ code: number; data: { has_more?: boolean; page_token?: string; items: Array<{
    message_id: string; thread_id: string; chat_id: string; deleted?: boolean; create_time?: string;
    msg_type?: string; body?: { content: string };
  }> } }>>(async () => ({ code: 0, data: { items: [] } }));
  const create = vi.fn(async (payload: { params: unknown; data: { content: string } }) => {
    void payload;
    return { data: { message_id: 'om_created' } };
  });
  const replyOwners: unknown[] = [];
  const getOwners: unknown[] = [];
  const deleteOwners: unknown[] = [];
  const reply = vi.fn(
    function (
      this: unknown,
      payload: {
        path: unknown;
        data: unknown;
      },
    ): Promise<{ code?: number; data: { message_id: string; thread_id?: string; chat_id?: string } }> {
      replyOwners.push(this);
      void payload;
      return Promise.resolve({ data: { message_id: 'om_replied', thread_id: 'omt_r1' } });
    },
  );
  const deleteMessage = vi.fn(
    function (this: unknown): Promise<{ code?: number; msg?: string; data?: object }> {
      deleteOwners.push(this);
      return Promise.resolve({ data: {} });
    },
  );
  const patch = vi.fn(
    async (): Promise<{ code?: number; msg?: string; data?: object }> => ({ data: {} }),
  );
  const getMessage = vi.fn(
    function (
      this: unknown,
      payload: { path: unknown },
    ): Promise<{
      code?: number;
      msg?: string;
      data?: {
        items?: Array<{
          message_id?: string;
          upper_message_id?: string;
          thread_id?: string;
          chat_id?: string;
          msg_type?: string;
          deleted?: boolean;
          body?: { content: string };
          sender?: { sender_type: string; sender_name?: string };
          mentions?: Array<{ key: string; name?: unknown }>;
        }>;
      };
    }> {
      getOwners.push(this);
      void payload;
      return Promise.resolve({ data: { items: [] } });
    },
  );
  const createFile = vi.fn(async (payload: { data: { file: Buffer; file_name: string } }): Promise<{ file_key?: string } | null> => {
    void payload;
    return { file_key: 'file_full' };
  });
  return { createFile, request, list, create, reply, deleteMessage, getMessage, patch, replyOwners, getOwners, deleteOwners };
});

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {
    request = larkMocks.request;
    im = {
      v1: {
        message: {
          list: larkMocks.list,
          create: larkMocks.create,
          reply: larkMocks.reply,
          delete: larkMocks.deleteMessage,
          get: larkMocks.getMessage,
          patch: larkMocks.patch,
        },
        messageReaction: { create: vi.fn(), delete: vi.fn() },
        image: { create: vi.fn() },
      },
      file: { create: larkMocks.createFile },
    };
  },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.mock('../ownerGuard.js', () => ({
  firstAllowed: vi.fn(() => 'ou_owner'),
  check: vi.fn(() => true),
}));

vi.mock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import * as outbound from '../outbound.js';
import { start } from '../streamingText.js';
import { createFeishuScope, getScope, runInScope } from '../moduleScope.js';
import type { IMHost } from '../../types.js';

const creds = { appId: 'cli_test', appSecret: 'secret', service: 'feishu' as const };
const otherCreds = { appId: 'cli_other_account', appSecret: 'secret', service: 'feishu' as const };

function rebindFresh(next = creds): void {
  outbound.unbindClient();
  outbound.bindClient({ appId: 'cli_test_reset', appSecret: '', service: 'feishu' });
  outbound.unbindClient();
  outbound.bindClient(next);
}

describe('feishu outbound lane routing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    rebindFresh();
  });

  it('threads the first progress reply and routes independent question and approval cards by receipt', async () => {
    const a = 'feishu-root:om_a:oc_dm';
    const b = 'feishu-root:om_b:oc_dm';
    const progress = await start('ou_owner', 'progress', { threadTs: a });
    await progress.finalize('answer');
    await outbound.sendText('ou_owner', 'follow-up', { threadTs: b });
    for (const [scope, body] of [[a, 'question'], [b, 'approval']] as const) {
      larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_' + body } });
      await outbound.sendInteractive('ou_owner', { body, buttons: [] }, { threadTs: scope });
    }
    expect(larkMocks.reply.mock.calls.map(([payload]) => payload)).toMatchObject(
      ['om_a', 'om_b', 'om_a', 'om_b'].map(message_id => ({ path: { message_id }, data: { reply_in_thread: true } })),
    );
    expect(outbound.resolveCardLane('om_approval', 'oc_dm')).toBe(b);
    expect(outbound.resolveCardLane('om_question', 'oc_dm')).toBe(a);
    expect(outbound.resolveCardLane('om_question', 'oc_other')).toBeNull();
    await expect(outbound.sendText('ou_other', 'wrong user', { threadTs: a })).rejects.toThrow();
    outbound.bindClient(otherCreds);
    expect(outbound.resolveCardLane('om_question', 'oc_dm')).toBeNull();
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps streamed and final cards on their creating connection (caller connected=%s)',
    async (callerConnected) => {
      vi.useFakeTimers();
      if (!callerConnected) outbound.unbindClient();
      const companion = createFeishuScope({ host: null, secretKeyPrefix: 'companion' });
      const handle = await runInScope(companion, () => {
        outbound.bindClient(otherCreds);
        return start('ou_companion_owner');
      });
      const creator = larkMocks.create.mock.contexts.at(-1);
      handle.append('draft');
      await vi.advanceTimersByTimeAsync(1500);
      expect(larkMocks.patch).toHaveBeenCalledTimes(1);
      expect(larkMocks.patch.mock.contexts[0]).toBe(creator);

      handle.replace('revised');
      await vi.advanceTimersByTimeAsync(1500);
      await handle.finalize('finished');
      expect(larkMocks.patch).toHaveBeenCalledTimes(3);
      for (const client of larkMocks.patch.mock.contexts) expect(client).toBe(creator);
      expect(larkMocks.create.mock.contexts.at(-1)).toBe(creator);
      expect(larkMocks.create).toHaveBeenCalledTimes(1);
      expect(larkMocks.patch).toHaveBeenLastCalledWith(expect.objectContaining({
        path: { message_id: handle.messageId },
        data: expect.objectContaining({ content: expect.stringContaining('finished') }),
      }));
      expect(larkMocks.request).not.toHaveBeenCalled();
    },
  );

  it('recalls an empty companion reply in its own scope even from another connection', async () => {
    const companion = createFeishuScope({ host: null, secretKeyPrefix: 'companion' });
    const handle = await runInScope(companion, () => {
      outbound.bindClient(otherCreds);
      return start('ou_companion_owner');
    });
    await handle.finalize('');
    expect(larkMocks.request.mock.contexts.at(-1)).toBe(
      runInScope(companion, () => outbound.getBoundClient()),
    );
    expect(larkMocks.request).toHaveBeenLastCalledWith({
      method: 'DELETE',
      url: `open-apis/im/v1/messages/${handle.messageId}`,
    });
  });

  it.each([false, true])('final stays in its lane and does not consume the next queued turn (thread=%s)', async (thread) => {
    const lane = thread ? 'g/oc_chat/omt_topic' : 'g/oc_chat';
    outbound.pushReplyAnchor(lane, 'om_first');
    outbound.pushReplyAnchor(lane, 'om_second');
    const handle = await start(lane);
    expect(larkMocks.reply.mock.calls[0][0].path).toEqual({ message_id: 'om_first' });
    await handle.finalize('answer');
    if (!thread) expect(larkMocks.reply.mock.calls[0][0].data).not.toHaveProperty('reply_in_thread');
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.create).not.toHaveBeenCalled();
    expect(larkMocks.patch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: { message_id: handle.messageId },
      data: expect.objectContaining({ content: expect.stringContaining('answer') }),
    }));
    expect(larkMocks.request).not.toHaveBeenCalled();
    const next = await start(lane);
    expect(larkMocks.reply.mock.calls.at(-1)?.[0].path).toEqual({ message_id: 'om_second' });
    next.close();
  });

  it.each([false, true])('failed final edit falls back in the same lane without taking the next turn (thread=%s)', async (thread) => {
    const lane = thread ? 'g/oc_chat/omt_topic' : 'g/oc_chat';
    outbound.pushReplyAnchor(lane, 'om_first');
    outbound.pushReplyAnchor(lane, 'om_second');
    const handle = await start(lane);
    larkMocks.patch.mockRejectedValueOnce(Object.assign(new Error('card no longer editable'), {
      response: { status: 400, data: { code: 230002 } },
    }));
    await handle.finalize('answer');
    if (thread) {
      expect(larkMocks.reply.mock.calls[1][0].path).toEqual({ message_id: 'om_first' });
      expect(larkMocks.create).not.toHaveBeenCalled();
    } else {
      expect(larkMocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        params: { receive_id_type: 'chat_id' },
        data: expect.objectContaining({ receive_id: 'oc_chat', content: expect.stringContaining('answer') }),
      }));
    }
    expect(larkMocks.request).not.toHaveBeenCalled();
    const next = await start(lane);
    expect(larkMocks.reply.mock.calls.at(-1)?.[0].path).toEqual({ message_id: 'om_second' });
    next.close();
  });

  it.each([
    { code: 230011, stage: 'final', thrown: false },
    { code: 230110, stage: 'final', thrown: true },
    { code: 230011, stage: 'intermediate', thrown: true },
    { code: 230110, stage: 'intermediate', thrown: false },
    { code: 230011, stage: 'retry', thrown: true },
    { code: 230110, stage: 'retry', thrown: false },
  ])('rebuilds a removed stream card before confirming the same answer: %j', async ({ code, stage, thrown }) => {
    vi.useFakeTimers();
    const handle = await start('ou_owner');
    handle.replace('answer');
    await vi.advanceTimersByTimeAsync(1500);
    expect(larkMocks.patch).toHaveBeenCalledOnce();
    if (stage === 'retry') larkMocks.patch.mockRejectedValueOnce(new Error('response lost'));
    if (thrown) larkMocks.patch.mockRejectedValueOnce({ response: { status: 400, data: { code } } });
    else larkMocks.patch.mockResolvedValueOnce({ code });
    if (stage === 'intermediate') {
      handle.replace('other draft');
      await vi.advanceTimersByTimeAsync(1500);
      larkMocks.patch.mockResolvedValueOnce({ code: 230002 });
    }
    expect(await handle.finalizeDelivered!('answer')).toBe(true);
    expect(larkMocks.create).toHaveBeenCalledTimes(2);
    expect(larkMocks.patch).toHaveBeenCalledTimes(stage === 'final' ? 2 : 3);
    expect(larkMocks.create.mock.calls[1][0].data.content).toContain('answer');
  });

  it('does not replace a card after removal on retry if the direct reply was revoked', async () => {
    let active = true;
    const handle = await start('ou_owner', 'waiting', { verifyDirectReply: async () => active });
    larkMocks.patch.mockRejectedValueOnce(new Error('response lost')).mockImplementationOnce(async () => {
      active = false;
      return { code: 230011 };
    });
    expect(await handle.finalizeDelivered!('answer')).toBe(false);
    expect(larkMocks.patch).toHaveBeenCalledTimes(2);
    expect(larkMocks.create).toHaveBeenCalledOnce();
  });

  it('replaces a removed stream card in the original topic without consuming the next turn', async () => {
    vi.useFakeTimers();
    const lane = 'g/oc_chat/omt_topic';
    outbound.pushReplyAnchor(lane, 'om_first');
    outbound.pushReplyAnchor(lane, 'om_second');
    const handle = await start(lane);
    handle.replace('answer');
    await vi.advanceTimersByTimeAsync(1500);
    larkMocks.patch.mockResolvedValueOnce({ code: 230011 });
    expect(await handle.finalizeDelivered!('answer')).toBe(true);
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.reply.mock.calls[1][0]).toMatchObject({
      path: { message_id: 'om_first' },
      data: { content: expect.stringContaining('answer') },
    });
    const next = await start(lane);
    expect(larkMocks.reply.mock.calls.at(-1)?.[0].path).toEqual({ message_id: 'om_second' });
    next.close();
  });

  it('does not confirm a removed stream card if replacing it fails', async () => {
    vi.useFakeTimers();
    const handle = await start('ou_owner');
    handle.replace('answer');
    await vi.advanceTimersByTimeAsync(1500);
    larkMocks.patch.mockResolvedValueOnce({ code: 230011 });
    larkMocks.create.mockRejectedValueOnce(new Error('replacement failed'));
    expect(await handle.finalizeDelivered!('answer')).toBe(false);
    expect(larkMocks.create).toHaveBeenCalledTimes(3);
    expect(larkMocks.create.mock.calls[2][0].data.content).not.toContain('answer');
  });

  it.each([{ status: 503, code: 230002 }, { status: 400, code: '230002' }, { status: 400, code: 0 }])(
    'treats ambiguous errors as unknown ($status, $code)', async ({ status, code }) => {
      const handle = await start('ou_owner');
      larkMocks.patch.mockRejectedValueOnce(Object.assign(new Error('ambiguous'), { response: { status, data: { code } } }))
        .mockResolvedValueOnce({ code: 0 });
      expect(await handle.finalizeDelivered!('answer')).toBe(true);
      expect(larkMocks.patch).toHaveBeenCalledTimes(2);
      for (const n of [1, 2]) {
        expect(larkMocks.patch).toHaveBeenNthCalledWith(n, expect.objectContaining({ path: { message_id: handle.messageId } }));
      }
      expect(larkMocks.create).toHaveBeenCalledOnce();
    },
  );

  it.each([400, 503])('does not resend after an unknown update followed by HTTP %s', async status => {
    const lane = 'g/oc_chat';
    outbound.pushReplyAnchor(lane, 'om_first');
    outbound.pushReplyAnchor(lane, 'om_second');
    const handle = await start(lane);
    larkMocks.patch.mockRejectedValueOnce(new Error('response lost'))
      .mockRejectedValueOnce(Object.assign(new Error('rejected'), { response: { status, data: { code: 230002 } } }));
    expect(await handle.finalizeDelivered!('body-marker')).toBe(false);
    expect(larkMocks.patch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([larkMocks.create.mock.calls, larkMocks.reply.mock.calls])).not.toContain('body-marker');
    const next = await start(lane);
    expect(larkMocks.reply.mock.calls.at(-1)?.[0].path).toEqual({ message_id: 'om_second' });
    next.close();
  });

  it('sends p2p messages via open_id unchanged', async () => {
    await outbound.sendText('ou_someone', 'hi');
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'open_id' },
        data: expect.objectContaining({ receive_id: 'ou_someone' }),
      }),
    );
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  it('group lane: first send replies to the trigger anchor, later sends go to chat_id', async () => {
    outbound.pushReplyAnchor('g/oc_group1', 'om_trigger1');

    await outbound.sendText('g/oc_group1', 'first');
    expect(larkMocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({ path: { message_id: 'om_trigger1' } }),
    );

    await outbound.sendText('g/oc_group1', 'second');
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'chat_id' },
        data: expect.objectContaining({ receive_id: 'oc_group1' }),
      }),
    );
  });

  it('topic lane: every send goes through the reply anchor', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');

    await outbound.sendText('g/oc_group1/omt_t1', 'a');
    await outbound.sendText('g/oc_group1/omt_t1', 'b');
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('topic lane without an anchor rejects instead of leaking into the main chat', async () => {
    await expect(outbound.sendText('g/oc_group1/omt_t1', 'x')).rejects.toThrow(/no reply anchor/);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each(['same', 'changed-before', 'changed-during', 'new-round', 'delete-failed'])(
    'empty claimed opener preserves the next reply target (%s)', async (transition) => {
      const lane = 'g/oc_group1/omt_t1';
      outbound.pushReplyAnchor(lane, 'om_opener');
      outbound.pushPatchableOpener(lane, 'om_opener', 'om_trigger');
      const handle = await start(lane);
      const replaceAccount = () => {
        rebindFresh(otherCreds);
        outbound.pushReplyAnchor(lane, 'om_new');
        outbound.pushPatchableOpener(lane, 'om_new', 'om_new_trigger');
        outbound.claimPatchableOpener(lane);
      };
      if (transition === 'changed-before') replaceAccount();
      if (transition === 'changed-during') larkMocks.request.mockImplementationOnce(async () => {
        replaceAccount();
        return { code: 0 };
      });
      if (transition === 'new-round') larkMocks.request.mockImplementationOnce(async () => {
        outbound.pushReplyAnchor(lane, 'om_new');
        outbound.pushPatchableOpener(lane, 'om_new', 'om_new_trigger');
        outbound.claimPatchableOpener(lane);
        return { code: 0 };
      });
      if (transition === 'delete-failed') {
        larkMocks.request.mockRejectedValueOnce(new Error('delete failed'));
        await expect(handle.finalize('')).rejects.toThrow('delete failed');
      } else {
        await handle.finalize('');
      }
      if (transition === 'changed-before') expect(larkMocks.request).not.toHaveBeenCalled();
      await outbound.sendText(lane, 'background result');
      const expected = transition === 'same' ? 'om_trigger'
        : transition === 'delete-failed' ? 'om_opener' : 'om_new';
      expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({
        path: { message_id: expected },
        data: expect.objectContaining(transition === 'same' ? { reply_in_thread: true } : {}),
      }));
    },
  );

  it.each(['streaming', 'consume'])('empty %s final does not consume a newer pending trigger', async (mode) => {
    const lane = 'g/oc_group1/omt_t1';
    outbound.pushReplyAnchor(lane, 'om_old');
    outbound.pushPatchableOpener(lane, 'om_old', 'om_old_trigger');
    const handle = await start(lane);
    const registerNext = () => {
      outbound.pushReplyAnchor(lane, 'om_next');
      outbound.pushPatchableOpener(lane, 'om_next', 'om_next_trigger');
    };
    if (mode === 'streaming') {
      larkMocks.request.mockImplementationOnce(async () => { registerNext(); return { code: 0 }; });
      await handle.finalize('');
    } else {
      registerNext();
      outbound.rearmAnchorToTrigger(lane, 'om_old');
    }
    await outbound.sendText(lane, 'old background result');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ path: { message_id: 'om_old_trigger' } }));
    expect(outbound.getOpenerTrigger(lane)).toBe('om_next_trigger');
    const next = await start(lane);
    await next.finalize('');
    await outbound.sendText(lane, 'next background result');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({
      path: { message_id: 'om_next_trigger' }, data: expect.objectContaining({ reply_in_thread: true }),
    }));
  });

  it('restores a cold topic anchor before streaming a background result', async () => {
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_deleted', thread_id: 'omt_t1', chat_id: 'oc_group1', deleted: true },
      { message_id: 'om_other', thread_id: 'omt_other', chat_id: 'oc_group1' },
      { message_id: 'om_saved', thread_id: 'omt_t1', chat_id: 'oc_group1' },
    ] } });
    await outbound.sendCardRaw('g/oc_group1/omt_t1', { body: 'background result' });
    await outbound.sendText('g/oc_group1/omt_t1', 'next result');
    expect(larkMocks.list).toHaveBeenCalledTimes(1);
    expect(larkMocks.list).toHaveBeenCalledWith({ params: {
      container_id_type: 'thread', container_id: 'omt_t1',
      sort_type: 'ByCreateTimeDesc', page_size: 50,
    } });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ path: { message_id: 'om_saved' } }));
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks proactive topic delivery after revocation during anchor lookup (plain=%s)', async (plain) => {
    let revoked = false;
    larkMocks.list.mockImplementationOnce(async () => {
      revoked = true;
      return { code: 0, data: { items: [{ message_id: 'om_saved', thread_id: 'omt_t1', chat_id: 'oc_group1' }] } };
    });
    await expect(outbound.sendProactiveText('g/oc_group1/omt_t1', 'message', {
      plain,
      assertCurrent: () => { if (revoked) throw new Error('CALLER_CHANGED'); },
    })).rejects.toThrow(/before message POST/);
    expect(larkMocks.list).toHaveBeenCalledOnce();
    expect(larkMocks.create).not.toHaveBeenCalled();
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  it.each(['direct', 'group', 'topic', 'reply'] as const)('sends the same Markdown v2 table to %s', async (destination) => {
    const table = '| Name | Value |\n| --- | --- |\n| A | 1 |';
    const lane = destination === 'direct' ? 'ou_owner' : destination === 'topic' ? 'g/oc_group1/omt_t1' : 'g/oc_group1';
    const inTopic = destination === 'topic';
    const explicitReply = destination === 'reply';
    if (inTopic) {
      larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
        { message_id: 'om_saved', thread_id: 'omt_t1', chat_id: 'oc_group1' },
      ] } });
    }
    const assertCurrent = vi.fn();
    await outbound.sendProactiveText(lane, table, {
      plain: false,
      ...(explicitReply ? { replyToMessageId: 'om_saved' } : {}),
      assertCurrent,
    });
    const posted = inTopic || explicitReply ? larkMocks.reply : larkMocks.create;
    expect(posted).toHaveBeenCalledOnce();
    const request = posted.mock.calls[0]![0] as { data: { msg_type: string; content: string } };
    expect(request.data.msg_type).toBe('interactive');
    expect(JSON.parse(request.data.content)).toMatchObject({
      schema: '2.0', body: { elements: [{ tag: 'markdown', content: table }] },
    });
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    if (inTopic || explicitReply) {
      expect(posted).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'om_saved' } }));
      expect(larkMocks.create).not.toHaveBeenCalled();
    } else {
      expect(larkMocks.reply).not.toHaveBeenCalled();
    }
  });

  it('keeps a newer inbound anchor when history lookup finishes', async () => {
    larkMocks.list.mockImplementationOnce(async () => {
      outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_live');
      return { code: 0, data: { items: [{ message_id: 'om_old', thread_id: 'omt_t1', chat_id: 'oc_group1' }] } };
    });
    await outbound.sendCardRaw('g/oc_group1/omt_t1', {});
    expect(larkMocks.reply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'om_live' } }));
  });

  it('rejects anchor lookup completion after account replacement', async () => {
    larkMocks.list.mockImplementationOnce(async () => {
      rebindFresh(otherCreds);
      return { code: 0, data: { items: [{ message_id: 'om_old', thread_id: 'omt_t1', chat_id: 'oc_group1' }] } };
    });
    await expect(outbound.sendCardRaw('g/oc_group1/omt_t1', {})).rejects.toThrow(/account replaced/);
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('does not send an already resolved target through a replacement account', async () => {
    const sending = outbound.sendText('ou_someone', 'old account output');
    rebindFresh(otherCreds);
    await expect(sending).rejects.toThrow(/account was replaced/);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('sendCardRaw advances to the next queued anchor per round', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_q1');
    outbound.pushReplyAnchor('g/oc_g', 'om_q2');

    await outbound.sendCardRaw('g/oc_g', { body: 1 });
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { message_id: 'om_q1' } }),
    );

    await outbound.sendCardRaw('g/oc_g', { body: 2 });
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { message_id: 'om_q2' } }),
    );
  });

  it('result-only group rounds reply to their own trigger messages', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_q1');
    const first = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    outbound.pushReplyAnchor('g/oc_g', 'om_q2');
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).not.toHaveBeenCalled();
    await first.finalize('first answer');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { message_id: 'om_q1' } }),
    );

    const second = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    await second.finalize('second answer');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { message_id: 'om_q2' } }),
    );
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.patch).not.toHaveBeenCalled();
  });

  it('keeps the result-only answer quoting its question after a mid-turn attachment', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_q1');
    const handle = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    await outbound.sendText('g/oc_g', 'attachment sent before the answer');
    await handle.finalize('answer');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_q1' },
        data: expect.objectContaining({ msg_type: 'interactive', content: expect.stringContaining('answer') }),
      }),
    );
  });

  it('keeps each result-only answer on its own question when rounds overlap', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_q1');
    const first = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    outbound.pushReplyAnchor('g/oc_g', 'om_q2');
    const second = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    await first.finalize('first answer');
    await second.finalize('second answer');
    expect(larkMocks.reply.mock.calls.map((call) => (call[0] as { path: { message_id: string } }).path.message_id))
      .toEqual(['om_q1', 'om_q2']);
  });

  it('sends a result-only turn that started without a question to the group without taking a later question', async () => {
    const scheduled = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    outbound.pushReplyAnchor('g/oc_g', 'om_q1');
    await scheduled.finalize('scheduled result');
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { receive_id_type: 'chat_id' } }),
    );

    const answer = await start('g/oc_g', 'working', undefined, { resultOnly: true });
    await answer.finalize('answer');
    expect(larkMocks.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path: { message_id: 'om_q1' } }),
    );
  });

  it('keeps a cold-topic result-only turn off a question that arrives while it runs', async () => {
    const before = String(Date.now() - 60_000);
    const scheduled = await start('g/oc_group1/omt_t1', 'working', undefined, { resultOnly: true });
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_q');
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_q', thread_id: 'omt_t1', chat_id: 'oc_group1', create_time: String(Date.now() + 60_000) },
      { message_id: 'om_saved', thread_id: 'omt_t1', chat_id: 'oc_group1', create_time: before },
    ] } });
    await scheduled.finalize('scheduled result');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ path: { message_id: 'om_saved' } }));

    const answer = await start('g/oc_group1/omt_t1', 'working', undefined, { resultOnly: true });
    await answer.finalize('answer');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ path: { message_id: 'om_q' } }));
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
  });

  it('finds the original topic past a page of newer messages', async () => {
    const topic = { thread_id: 'omt_t1', chat_id: 'oc_group1' };
    const handle = await start('g/oc_group1/omt_t1', undefined, undefined, { resultOnly: true });
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: {
      items: [{ ...topic, message_id: 'om_new', create_time: String(Date.now() + 60_000) }],
      has_more: true, page_token: 'older',
    } }).mockResolvedValueOnce({ code: 0, data: {
      items: [{ ...topic, message_id: 'om_saved', create_time: String(Date.now() - 60_000) }],
    } });
    await handle.finalize('scheduled result');
    expect(larkMocks.list).toHaveBeenLastCalledWith(expect.objectContaining({
      params: expect.objectContaining({ page_token: 'older' }),
    }));
    expect(larkMocks.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: { message_id: 'om_saved' } }));
  });

  it('delivers permission cards to the owner DM with the note prefixed', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_t');
    await outbound.sendInteractive(
      'g/oc_g',
      { body: '要执行危险操作', buttons: [] },
      { deliverToOwnerDm: true, ownerDmNote: '来自群聊的授权请求' },
    );
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'open_id' },
        data: expect.objectContaining({ receive_id: 'ou_owner' }),
      }),
    );
    const createArg = larkMocks.create.mock.calls[0]?.[0];
    expect(JSON.stringify(JSON.parse(createArg?.data.content ?? '{}'))).toContain(
      '来自群聊的授权请求',
    );
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  describe('授权卡片完整、原样显示命令', () => {
    const cardSpec = (full: string) => {
      const text = `${full.slice(0, 800)}…`;
      return {
        title: 'Approve',
        body: `**Params**\n\`\`\`\n${text}\n\`\`\``,
        buttons: [{ id: 'allow', label: 'Allow' }],
        verbatim: { text, full },
      };
    };
    const messageOf = (call: unknown[]) => (call[0] as { data: { msg_type: string; content: string; receive_id?: string } }).data;

    it.each([
      `echo ${'x'.repeat(1500)} **end**`,
      `cat <<E\n\`\`\`\n${'x'.repeat(1500)} **end** \`date\`\nE`,
    ])('先把完整命令发到机器人所属用户的私聊 %#', async (full) => {
      outbound.pushReplyAnchor('g/oc_g', 'om_t');
      await outbound.sendInteractive('g/oc_g', cardSpec(full), { deliverToOwnerDm: true, ownerDmNote: 'From group' });
      const sent = [...larkMocks.create.mock.calls, ...larkMocks.reply.mock.calls].map(messageOf);
      expect(sent.map((m) => m.receive_id)).toEqual(['ou_owner', undefined]);
      const complete = JSON.parse(sent[0]!.content) as { elements: Array<{ tag: string; text?: { content: string } }> };
      expect(complete.elements).toContainEqual({ tag: 'div', text: { tag: 'plain_text', content: full } });
      expect(JSON.parse(sent[1]!.content).elements).toContainEqual({
        tag: 'div', text: { tag: 'plain_text', content: cardSpec(full).verbatim.text },
      });
      expect(complete.elements.some((el) => el.tag === 'action')).toBe(false);
      expect(sent[1]!.content).toContain('"action"');
      expect(larkMocks.reply.mock.calls[0]![0].path).toEqual({ message_id: 'om_created' });
    });

    it('两个超长授权交错发送时, 每张卡片都回复自己的完整命令', async () => {
      const complete = new Map<string, string>();
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const post = larkMocks.create.getMockImplementation()!;
      larkMocks.create.mockImplementation(async (payload) => {
        const id = `om_full_${complete.size}`;
        complete.set(id, payload.data.content);
        if (complete.size === 1) await held;
        return { data: { message_id: id } };
      });
      const send = (name: string) => outbound.sendInteractive('g/oc_g', {
        ...cardSpec('x'.repeat(1500) + name), title: name,
      }, { deliverToOwnerDm: true });
      try {
        const first = send('A');
        await send('B');
        release();
        await first;
      } finally { larkMocks.create.mockImplementation(post); }
      const cards = larkMocks.reply.mock.calls.map(([payload]) => payload as { path: { message_id: string }; data: { content: string } });
      expect(cards).toHaveLength(2);
      for (const [card, name] of [[cards[0]!, 'B'], [cards[1]!, 'A']] as const) {
        expect(card.data.content).toContain(`**${name}**`);
        expect(complete.get(card.path.message_id)).toContain(`x${name}`);
      }
    });

    it('话题里的卡片, 完整命令发到同一个话题', async () => {
      outbound.pushReplyAnchor('g/oc_g/omt_t1', 'om_t');
      await outbound.sendInteractive('g/oc_g/omt_t1', cardSpec('x'.repeat(1500)));
      expect(larkMocks.reply.mock.calls.map(([payload]) => payload)).toMatchObject(
        ['om_t', 'om_replied'].map((message_id) => ({ path: { message_id } })),
      );
      expect(larkMocks.create).not.toHaveBeenCalled();
    });

    it('私聊话题里的卡片回复完整命令时留在同一个话题', async () => {
      await outbound.sendInteractive('ou_owner', cardSpec('x'.repeat(1500)), { threadTs: 'feishu-root:om_root:oc_dm' });
      expect(larkMocks.reply.mock.calls.map(([payload]) => payload)).toMatchObject(
        ['om_root', 'om_replied'].map((message_id) => ({ path: { message_id }, data: { reply_in_thread: true } })),
      );
    });

    it('一张卡片放不下时发文件', async () => {
      const full = '长'.repeat(20_000);
      await outbound.sendInteractive('g/oc_g', cardSpec(full), { deliverToOwnerDm: true });
      expect(larkMocks.createFile.mock.calls[0]![0].data.file.toString('utf8')).toBe(full);
      expect(larkMocks.create.mock.calls.map(messageOf).map((m) => [m.receive_id, m.msg_type])).toEqual([['ou_owner', 'file']]);
      expect(larkMocks.reply.mock.calls.map(([payload]) => payload)).toMatchObject([
        { path: { message_id: 'om_created' }, data: { msg_type: 'interactive' } },
      ]);
    });

    it('完整命令没发出去时不发卡片', async () => {
      larkMocks.create.mockRejectedValueOnce(new Error('send failed'));
      await expect(outbound.sendInteractive('ou_owner', cardSpec('x'.repeat(1500)))).rejects.toThrow('send failed');
      expect(larkMocks.create).toHaveBeenCalledTimes(1);
      larkMocks.create.mockClear();
      larkMocks.createFile.mockResolvedValueOnce(null);
      await expect(outbound.sendInteractive('ou_owner', cardSpec('x'.repeat(40_000)))).rejects.toThrow();
      expect(larkMocks.create).not.toHaveBeenCalled();
    });

    it('完整命令发出后所属用户换了, 就不再发卡片', async () => {
      const { firstAllowed } = await import('../ownerGuard.js');
      const owner = vi.mocked(firstAllowed);
      larkMocks.create.mockImplementationOnce(async () => {
        owner.mockReturnValue('ou_other');
        return { data: { message_id: 'om_full' } };
      });
      try {
        await expect(outbound.sendInteractive('g/oc_g', cardSpec('x'.repeat(1500)), { deliverToOwnerDm: true })).rejects.toThrow();
        expect(larkMocks.create).toHaveBeenCalledTimes(1);
      } finally { owner.mockReturnValue('ou_owner'); }
    });

    it('上传完整命令时所属用户换了, 文件和卡片都不再发', async () => {
      const { firstAllowed } = await import('../ownerGuard.js');
      const owner = vi.mocked(firstAllowed);
      larkMocks.createFile.mockImplementationOnce(async () => {
        owner.mockReturnValue('ou_other');
        return { file_key: 'file_full' };
      });
      try {
        await expect(outbound.sendInteractive('g/oc_g', cardSpec('x'.repeat(40_000)), { deliverToOwnerDm: true })).rejects.toThrow();
        expect(larkMocks.createFile).toHaveBeenCalledTimes(1);
        expect(larkMocks.create).not.toHaveBeenCalled();
      } finally { owner.mockReturnValue('ou_owner'); }
    });

    it('私聊话题的短命令卡片发出前所属用户换了, 就不再发', async () => {
      const { firstAllowed } = await import('../ownerGuard.js');
      const owner = vi.mocked(firstAllowed);
      try {
        const sending = outbound.sendInteractive('ou_owner', {
          ...cardSpec(''), body: '```\nls\n```', verbatim: { text: 'ls', full: 'ls' },
        }, { threadTs: 'feishu-root:om_root:oc_p2p' });
        owner.mockReturnValue('ou_other');
        await expect(sending).rejects.toThrow();
        expect(larkMocks.reply).not.toHaveBeenCalled();
        expect(larkMocks.create).not.toHaveBeenCalled();
      } finally { owner.mockReturnValue('ou_owner'); }
    });

    it('命令能完整显示时只发卡片', async () => {
      await outbound.sendInteractive('ou_owner', {
        ...cardSpec(''), body: '```\nls\n```', verbatim: { text: 'ls', full: 'ls' },
      });
      expect(larkMocks.create).toHaveBeenCalledTimes(1);
    });
  });

  it('ignores deliverToOwnerDm for non-lane userIds', async () => {
    expect(outbound.routesOwnerDmCard('g/oc_g')).toBe(true);
    expect(outbound.routesOwnerDmCard('ou_dm_user')).toBe(false);
    await outbound.sendInteractive(
      'ou_dm_user',
      { body: 'hi', buttons: [] },
      { deliverToOwnerDm: true },
    );
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ receive_id: 'ou_dm_user' }),
      }),
    );
  });

  it('refuses owner-DM delivery without a bound owner instead of falling back to the source group', async () => {
    const { firstAllowed } = await import('../ownerGuard.js');
    const owner = vi.mocked(firstAllowed);
    owner.mockReturnValue(null);
    outbound.pushReplyAnchor('g/oc_g', 'om_t');
    try {
      await expect(outbound.sendInteractive(
        'g/oc_g',
        { body: '要执行危险操作', buttons: [] },
        { deliverToOwnerDm: true },
      )).rejects.toThrow(/owner/);
      expect(larkMocks.create).not.toHaveBeenCalled();
      expect(larkMocks.reply).not.toHaveBeenCalled();
    } finally {
      owner.mockReturnValue('ou_owner');
    }
  });

  it.each(['media', 'file'])('resolves %s video only from the exact parent and topic', async (msg_type) => {
    const parent = {
      message_id: 'om_parent', chat_id: 'oc_group1', thread_id: 'omt_topic', msg_type,
      body: { content: JSON.stringify({ file_key: 'file_clip', file_name: 'clip.MP4', image_key: 'img_cover' }) },
    };
    const resolve = () => outbound.resolveTopicVideo('om_parent', 'oc_group1', 'omt_topic');
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [parent] } });
    expect((await resolve())?.attachments).toEqual([
      { kind: 'file', messageId: 'om_parent', fileKey: 'file_clip', fileName: 'clip.MP4', video: true },
    ]);
    for (const change of [
      { message_id: 'om_other' }, { chat_id: 'oc_other' }, { thread_id: 'omt_other' },
      { deleted: true }, { msg_type: 'merge_forward' }, { msg_type: 'image' },
      { msg_type: 'file', body: { content: JSON.stringify({ file_key: 'file_doc', file_name: 'notes.pdf' }) } },
      { body: { content: '{}' } },
    ]) {
      larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [{ ...parent, ...change }] } });
      expect(await resolve()).toBeNull();
    }
    larkMocks.getMessage.mockResolvedValueOnce({ code: 99991672 });
    expect(await resolve()).toBeNull();
  });

  it('resolves an exact reply message from the same chat', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent',
            chat_id: 'oc_group1',
            msg_type: 'text',
            body: { content: JSON.stringify({ text: 'Omarchy @_user_1 发布了' }) },
            sender: { sender_type: 'user', sender_name: '张乾' },
            mentions: [{ key: '@_user_1', name: 'Quattro' }],
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent', 'oc_group1')).resolves.toEqual({
      replyContext: {
        messageId: 'om_parent',
        author: '张乾',
        text: 'Omarchy @Quattro 发布了',
      },
    });
    expect(larkMocks.getMessage).toHaveBeenCalledWith({
      params: { user_id_type: 'open_id', with_sender_name: true },
      path: { message_id: 'om_parent' },
    });
  });

  it('replaces mention placeholders even when name is missing or not a string', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_nameless',
            chat_id: 'oc_group1',
            msg_type: 'text',
            body: { content: JSON.stringify({ text: 'hi @_user_1 @_user_2' }) },
            sender: { sender_type: 'user', sender_name: 'Alice' },
            mentions: [{ key: '@_user_1' }, { key: '@_user_2', name: 42 }],
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_nameless', 'oc_group1')).resolves.toEqual({
      replyContext: { messageId: 'om_parent_nameless', author: 'Alice', text: 'hi @user @user' },
    });
  });

  it('retains quoted media references for bounded host downloads', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_image',
            chat_id: 'oc_group1',
            msg_type: 'image',
            body: { content: JSON.stringify({ image_key: 'img_parent' }) },
            sender: { sender_type: 'user', sender_name: 'Alice' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_image', 'oc_group1')).resolves.toEqual({
      replyContext: {
        messageId: 'om_parent_image',
        author: 'Alice', text: '[图片]',
      },
      attachments: [{ kind: 'image', imageKey: 'img_parent', messageId: 'om_parent_image' }],
    });
  });

  it('expands only descendants of the requested merged forward and binds attachments to outer envelope', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_foreign', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"private"}' } },
      { message_id: 'om_bundle', chat_id: 'oc_group1', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } },
      { message_id: 'om_text', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"first"}' }, sender: { sender_type: 'user', sender_name: 'Alice' } },
      { message_id: 'om_nested', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'merge_forward' },
      { message_id: 'om_image', upper_message_id: 'om_nested', chat_id: 'oc_third', msg_type: 'image', body: { content: '{"image_key":"img_child"}' } },
      { message_id: 'om_post', upper_message_id: 'om_nested', chat_id: 'oc_third', msg_type: 'post', body: { content: JSON.stringify({ title: '', content: [[{ tag: 'img', image_key: 'img_post' }]] }) } },
      { message_id: 'om_file', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'file', body: { content: JSON.stringify({ file_key: 'file_k', file_name: 'spec.pdf' }) } },
      { message_id: 'om_media', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'media', body: { content: JSON.stringify({ file_key: 'vid_k', file_name: 'clip.mp4' }) } },
      { message_id: 'om_deleted', upper_message_id: 'om_bundle', deleted: true, msg_type: 'text', body: { content: '{"text":"deleted"}' } },
      { message_id: 'om_unrelated', upper_message_id: 'om_elsewhere', msg_type: 'text', body: { content: '{"text":"unrelated"}' } },
      { message_id: 'om_cross_chat', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"cross-chat"}' } },
    ] } });
    const result = await outbound.resolveReplyMessage('om_bundle', 'oc_group1');
    expect(result?.replyContext.text).toBe(
      '[合并转发消息]\n[Alice] first\n[user] [合并转发消息]\n[user] [图片]\n[user] [图片]\n[user] [文件: spec.pdf]\n[user] [文件: clip.mp4]\n[user] cross-chat',
    );
    expect(result?.attachments).toEqual([
      { kind: 'image', imageKey: 'img_child', messageId: 'om_bundle' },
      { kind: 'image', imageKey: 'img_post', messageId: 'om_bundle' },
      { kind: 'file', fileKey: 'file_k', fileName: 'spec.pdf', messageId: 'om_bundle' },
      { kind: 'file', fileKey: 'vid_k', fileName: 'clip.mp4', video: true, messageId: 'om_bundle' },
    ]);
  });

  it('expands nested envelopes whose descendants require another read and keeps outer messageId', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_bundle', chat_id: 'oc_group1', msg_type: 'merge_forward' },
      { message_id: 'om_nested', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'merge_forward' },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_nested', chat_id: 'oc_other', msg_type: 'merge_forward' },
      { message_id: 'om_child', upper_message_id: 'om_nested', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"nested content"}' } },
      { message_id: 'om_child_img', upper_message_id: 'om_nested', chat_id: 'oc_other', msg_type: 'image', body: { content: '{"image_key":"img_nested"}' } },
    ] } });
    const resolved = await outbound.resolveReplyMessage('om_bundle', 'oc_group1');
    expect(resolved?.replyContext.text).toContain('nested content');
    expect(resolved?.attachments).toEqual([{ kind: 'image', imageKey: 'img_nested', messageId: 'om_bundle' }]);
  });

  it('includes merged-forward text and binds cross-chat child resources to outer envelope in group history', async () => {
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_history', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_history', chat_id: 'oc_group1', msg_type: 'merge_forward' },
      { message_id: 'om_child', upper_message_id: 'om_history', chat_id: 'oc_other', msg_type: 'image', body: { content: '{"image_key":"img_history"}' } },
    ] } });
    const page = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1' });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({
      messageId: 'om_history', text: '[合并转发消息]\n[user] [图片]',
      attachments: [{ kind: 'image', imageKey: 'img_history', messageId: 'om_history' }],
    });
  });

  it('excludes the trigger and other topics before expanding merged history', async () => {
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_trigger', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward' },
      { message_id: 'om_other_topic', chat_id: 'oc_group1', thread_id: 'omt_other', msg_type: 'merge_forward' },
      { message_id: 'om_kept', chat_id: 'oc_group1', thread_id: '', msg_type: 'text', body: { content: '{"text":"retained"}' } },
    ] } });
    const result = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1', excludeMessageId: 'om_trigger' });
    expect(result.messages.map((item) => item.text)).toEqual(['retained']);
    expect(larkMocks.getMessage).not.toHaveBeenCalled();
  });

  it('shares merged-history reads across nested envelopes and pages', async () => {
    const mergeForwardReadBudget = { remaining: 2 };
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_bundle', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward' },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_bundle', chat_id: 'oc_group1', msg_type: 'merge_forward' },
      { message_id: 'om_nested', upper_message_id: 'om_bundle', msg_type: 'merge_forward' },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_nested', msg_type: 'merge_forward' },
      { message_id: 'om_child', upper_message_id: 'om_nested', msg_type: 'text', body: { content: '{"text":"nested record"}' } },
    ] } });
    const first = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1', mergeForwardReadBudget });
    expect(first.messages[0]?.text).toContain('nested record');
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_older_bundle', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward' },
      { message_id: 'om_text', chat_id: 'oc_group1', thread_id: '', msg_type: 'text', body: { content: '{"text":"older text"}' } },
    ] } });
    const second = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1', pageToken: 'older', mergeForwardReadBudget });
    expect(second.messages.map((item) => item.text)).toEqual(['older text', '[合并转发消息：读取预算已用完]']);
    expect(larkMocks.getMessage).toHaveBeenCalledTimes(2);
  });

  it('keeps an unreadable merged forward visible rather than dropping it', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_empty', chat_id: 'oc_group1', msg_type: 'merge_forward' },
    ] } });
    expect((await outbound.resolveReplyMessage('om_empty', 'oc_group1'))?.replyContext.text).toContain('未能读取子消息');
  });

  it('extracts markdown from a replied bot v2 interactive card', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_card',
            chat_id: 'oc_group1',
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({
                schema: '2.0',
                config: { update_multi: true },
                body: {
                  elements: [{ tag: 'markdown', content: '这是上一条完整答案' }],
                },
              }),
            },
            sender: { sender_type: 'app', sender_name: 'Cindy' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_card', 'oc_group1')).resolves.toEqual({
      replyContext: {
        messageId: 'om_parent_card',
        author: 'Cindy',
        text: '这是上一条完整答案',
        isBot: true,
      },
    });
  });

  it('returns null for an interactive parent whose card text cannot be recovered', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_template',
            chat_id: 'oc_group1',
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({ type: 'template', data: { template_id: 'ctp_x' } }),
            },
            sender: { sender_type: 'app', sender_name: 'Cindy' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_template', 'oc_group1')).resolves.toBeNull();
  });

  it('drops a reply parent that does not belong to the triggering chat', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent',
            chat_id: 'oc_other',
            msg_type: 'text',
            body: { content: JSON.stringify({ text: '不应带出' }) },
            sender: { sender_type: 'user', sender_name: 'Other' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent', 'oc_group1')).resolves.toBeNull();
  });

  it('openThread replies with a patchable card + reply_in_thread + uuid, returns opened', async () => {
    const res = await outbound.openThread('om_root1');
    expect(larkMocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_root1' },
        data: expect.objectContaining({
          msg_type: 'interactive',
          reply_in_thread: true,
          uuid: 'om_root1',
        }),
      }),
    );
    expect(res).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
  });

  it('openThread is idempotent per trigger message (duplicate delivery opens no second topic)', async () => {
    const first = outbound.openThread('om_root2');
    const second = outbound.openThread('om_root2');
    expect(await first).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
    expect(await second).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
  });

  it('openThread recovers the thread_id via message.get when the reply response lacks it', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockResolvedValueOnce({
      data: { items: [{ thread_id: 'omt_recovered' }] },
    });
    const res = await outbound.openThread('om_root3');
    expect(res).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_recovered' });
    expect(larkMocks.getMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_replied' },
    });
    expect(larkMocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('openThread recalls the opener and returns degraded when thread_id is unrecoverable', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockResolvedValueOnce({ data: { items: [] } });
    await expect(outbound.openThread('om_root4')).resolves.toEqual({ kind: 'degraded' });
    expect(larkMocks.deleteMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_replied' },
    });
  });

  it('openThread recalls the opener and returns degraded when message.get itself fails', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockRejectedValueOnce(new Error('get failed'));
    await expect(outbound.openThread('om_root5')).resolves.toEqual({ kind: 'degraded' });
    expect(larkMocks.deleteMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_replied' },
    });
  });

  it('openThread returns orphaned (not degraded) when recall fails too', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockRejectedValueOnce(new Error('get failed'));
    larkMocks.deleteMessage.mockRejectedValueOnce(new Error('delete failed'));
    await expect(outbound.openThread('om_root6')).resolves.toEqual({
      kind: 'orphaned',
      openerMessageId: 'om_replied',
    });
  });

  it('openThread treats a business-error delete response as failed recall (orphaned)', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockRejectedValueOnce(new Error('get failed'));
    larkMocks.deleteMessage.mockResolvedValueOnce({ code: 99991672, msg: 'no permission' });
    await expect(outbound.openThread('om_root7')).resolves.toEqual({
      kind: 'orphaned',
      openerMessageId: 'om_replied',
    });
  });

  it('openThread returns degraded instead of throwing when the API fails', async () => {
    larkMocks.reply.mockRejectedValueOnce(new Error('no thread permission'));
    await expect(outbound.openThread('om_root8')).resolves.toEqual({ kind: 'degraded' });
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('openThread retries an uncertain timeout with the same uuid and recovers', async () => {
    larkMocks.reply
      .mockRejectedValueOnce(Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ETIMEDOUT' }))
      .mockResolvedValueOnce({ data: { message_id: 'om_recovered', thread_id: 'omt_recovered' } });
    await expect(outbound.openThread('om_root_timeout')).resolves.toEqual({
      kind: 'opened',
      messageId: 'om_recovered',
      threadId: 'omt_recovered',
    });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.reply.mock.calls.every((call) => {
      const data = call[0]?.data as { uuid?: string } | undefined;
      return data?.uuid === 'om_root_timeout';
    })).toBe(true);
  });

  it('openThread does not degrade after bounded uncertain retries still have no receipt', async () => {
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    larkMocks.reply
      .mockRejectedValueOnce(reset)
      .mockRejectedValueOnce(reset)
      .mockRejectedValueOnce(reset);
    await expect(outbound.openThread('om_root_unconfirmed')).resolves.toEqual({
      kind: 'unconfirmed',
    });
    expect(larkMocks.reply).toHaveBeenCalledTimes(3);
    expect(larkMocks.deleteMessage).not.toHaveBeenCalled();
    await expect(outbound.openThread('om_root_unconfirmed')).resolves.toEqual({
      kind: 'opened',
      messageId: 'om_replied',
      threadId: 'omt_r1',
    });
  });

  it('evictOpenThreadOutcome drops the cached result so the next call retries the API', async () => {
    larkMocks.reply.mockRejectedValueOnce(new Error('old client gone'));
    await expect(outbound.openThread('om_root9')).resolves.toEqual({ kind: 'degraded' });

    outbound.evictOpenThreadOutcome('om_root9');
    const retried = await outbound.openThread('om_root9');
    expect(retried).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
  });

  it('recallOwnMessage returns true on success and false on business error or throw', async () => {
    await expect(outbound.recallOwnMessage('om_ok')).resolves.toBe(true);
    larkMocks.deleteMessage.mockResolvedValueOnce({ code: 99991672, msg: 'rejected' });
    await expect(outbound.recallOwnMessage('om_rejected')).resolves.toBe(false);
    larkMocks.deleteMessage.mockRejectedValueOnce(new Error('network down'));
    await expect(outbound.recallOwnMessage('om_throw')).resolves.toBe(false);
  });

  it('updateInteractive / patchCardRaw reject HTTP 200 with a non-zero Feishu code', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_t', 'om_anchor');
    larkMocks.patch.mockResolvedValueOnce({ code: 99991663, msg: 'card not editable' });
    await expect(
      outbound.updateInteractive('om_opener', { body: '终态', buttons: [] }),
    ).rejects.toThrow(/99991663|card not editable/);

    larkMocks.patch.mockResolvedValueOnce({ code: 230002, msg: 'permission denied' });
    await expect(outbound.patchCardRaw('om_opener', { schema: '2.0' })).rejects.toThrow(
      /230002|permission denied/,
    );

    larkMocks.patch.mockResolvedValueOnce({ code: 0, data: {} });
    await expect(
      outbound.updateInteractive('om_opener', { body: 'ok', buttons: [] }),
    ).resolves.toBeUndefined();
    larkMocks.patch.mockResolvedValueOnce({ data: {} });
    await expect(outbound.patchCardRaw('om_opener', { schema: '2.0' })).resolves.toBeUndefined();
  });

  it('openThread pins recovery/recall to the client that created the opener', async () => {
    const creds2 = { appId: 'cli_other', appSecret: 'secret2', service: 'feishu' as const };
    const replyBase = larkMocks.replyOwners.length;
    const getBase = larkMocks.getOwners.length;
    const deleteBase = larkMocks.deleteOwners.length;
    larkMocks.reply.mockImplementationOnce(function (this: unknown) {
      larkMocks.replyOwners.push(this);
      return Promise.resolve({ data: { message_id: 'om_replied' } });
    });
    larkMocks.getMessage.mockImplementationOnce(function (this: unknown, payload: { path: unknown }) {
      larkMocks.getOwners.push(this);
      void payload;
      outbound.bindClient(creds2);
      return Promise.resolve({ data: { items: [] } });
    });
    await expect(outbound.openThread('om_pin1')).resolves.toEqual({ kind: 'degraded' });

    const replyCtx = larkMocks.replyOwners[replyBase];
    const getCtx = larkMocks.getOwners[getBase];
    const delCtx = larkMocks.deleteOwners[deleteBase];
    expect(getCtx).toBe(replyCtx);
    expect(delCtx).toBe(replyCtx);
  });

  it('账号替换后清空群 lane 锚点, 不再 reply 到旧账号的触发消息', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_old');
    outbound.unbindClient();
    outbound.bindClient(otherCreds);
    await outbound.sendText('g/oc_g', 'later');
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ params: { receive_id_type: 'chat_id' } }),
    );
  });

  it('rearmAnchorToTrigger: 回拨到触发消息的回复带 reply_in_thread 落回话题', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p9', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p9', 'om_opener', 'om_trigger');
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p9')).toBe('om_opener');

    expect(outbound.rearmAnchorToTrigger('g/oc_g/omt_p9', 'om_opener')).toBe(true);
    await outbound.sendText('g/oc_g/omt_p9', '兜底回复');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_trigger' },
        data: expect.objectContaining({ reply_in_thread: true }),
      }),
    );
    expect(outbound.rearmAnchorToTrigger('g/oc_g/omt_p9', 'om_opener')).toBe(false);
  });

  it('暂存队列容量淘汰记录 opener id, 连接恢复时撤回(不留思考卡)', async () => {
    for (let i = 0; i < 51; i++) {
      outbound.deferOpenerConsume({ userId: `g/oc_g/omt_ev${i}`, openerId: `om_ev${i}`, markdown: 'x' });
    }
    const pending = outbound.drainDeferredOpenerConsumes();
    expect(pending).toHaveLength(50);
    const evicted = outbound.drainEvictedOpeners();
    expect(evicted).toEqual(['om_ev0']);
  });

  it('claimPatchableOpener consumes the registered opener exactly once', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p1', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p1', 'om_opener');

    expect(outbound.claimPatchableOpener('g/oc_g/omt_p1')).toBe('om_opener');
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p1')).toBeNull();
  });

  it('账号替换后 pending opener 不可再被认领', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p2', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p2', 'om_opener');

    outbound.unbindClient();
    outbound.bindClient(otherCreds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p2')).toBeNull();
  });

  it('明确清除凭证(forgetBoundAccount)后同凭证重绑不保留旧 opener', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p8', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p8', 'om_opener', 'om_trigger');

    outbound.unbindClient();
    outbound.forgetBoundAccount();
    outbound.bindClient(creds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p8')).toBeNull();
  });

  it('同账号重连(rebind 同凭证)保留 pending opener, 仍可被认领', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_keep', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_keep', 'om_opener');

    outbound.unbindClient();
    outbound.bindClient(creds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_keep')).toBe('om_opener');
  });

  it('同账号重连保留话题锚点, 后续出站仍能 reply 不丢进群主流', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_keep2', 'om_anchor');

    outbound.unbindClient();
    outbound.bindClient(creds);
    await outbound.sendText('g/oc_g/omt_keep2', 'after-reconnect');
    expect(larkMocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({ path: { message_id: 'om_anchor' } }),
    );
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('账号真正替换(appId 变化)时清空 pending opener 与话题锚点', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_drop', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_drop', 'om_opener');

    outbound.unbindClient();
    outbound.bindClient(otherCreds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_drop')).toBeNull();
    await expect(outbound.sendText('g/oc_g/omt_drop', 'after-switch')).rejects.toThrow(
      /no reply anchor/,
    );
  });
});

describe('feishu card lane registry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rebindFresh();
  });

  it('registers topic-lane cards and resolves them back to the same lane', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');
    const { messageId } = await outbound.sendInteractive('g/oc_group1/omt_t1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出', payload: { botAppId: 'cli_x' } }],
    });
    expect(messageId).toBe('om_replied');
    expect(outbound.resolveCardLane('om_replied', 'oc_group1')).toBe('g/oc_group1/omt_t1');
  });

  it('registers plain group-lane cards (openThread 失败降级路径)', async () => {
    outbound.pushReplyAnchor('g/oc_group1', 'om_trigger1');
    const { messageId } = await outbound.sendInteractive('g/oc_group1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    expect(outbound.resolveCardLane(messageId, 'oc_group1')).toBe('g/oc_group1');
  });

  it('does not register p2p (DM) cards — callback keeps the open_id', async () => {
    await outbound.sendInteractive('ou_dm_user', {
      body: 'hi',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    expect(outbound.resolveCardLane('om_created', 'ou_dm_user')).toBeNull();
  });

  it('does not register deliverToOwnerDm cards (they live in the owner DM)', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_t');
    const { messageId } = await outbound.sendInteractive(
      'g/oc_g',
      { body: '要执行危险操作', buttons: [{ id: 'permission:allow:once', label: '允许' }] },
      { deliverToOwnerDm: true },
    );
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ receive_id: 'ou_owner' }) }),
    );
    expect(outbound.resolveCardLane(messageId, 'oc_g')).toBeNull();
  });

  it('rejects a lane lookup whose chatId does not match the callback chat', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');
    await outbound.sendInteractive('g/oc_group1/omt_t1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    expect(outbound.resolveCardLane('om_replied', 'oc_another_group')).toBeNull();
  });

  it('unbindClient clears the registry (no cross-generation mismatch)', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');
    await outbound.sendInteractive('g/oc_group1/omt_t1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    outbound.unbindClient();
    expect(outbound.resolveCardLane('om_replied', 'oc_group1')).toBeNull();
  });
});

describe('verified group topic anchors', () => {
  const lane = 'g/oc_group/omt_topic';
  const anchor = { message_id: 'om_anchor', chat_id: 'oc_group', thread_id: 'omt_topic' };
  const stored = new Map<string, string>();
  const host = { secrets: {
    read: (key: string) => stored.get(key) ?? null,
    readResult: (key: string) => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
    write: (key: string, value: string) => { stored.set(key, value); return true; },
  } } as IMHost;
  let previousHost: IMHost | null;
  let previousUpgrade: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    stored.clear();
    const scope = getScope();
    previousHost = scope.host;
    previousUpgrade = scope.scheduledTopicUpgrade;
    scope.host = host;
    scope.scheduledTopicUpgrade = true;
    rebindFresh();
  });
  afterEach(() => {
    getScope().host = previousHost;
    getScope().scheduledTopicUpgrade = previousUpgrade;
  });

  it.each([
    { ...anchor, message_id: 'om_other' },
    { ...anchor, chat_id: 'oc_other' },
    { ...anchor, thread_id: 'omt_other' },
    { ...anchor, thread_id: undefined },
    { ...anchor, root_id: 'om_other_root' },
    { ...anchor, deleted: true },
  ])('rejects an invalid root without searching topic history (%j)', async item => {
    outbound.pushReplyAnchor(lane, 'om_trigger', anchor.message_id);
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [item] } });
    await expect(outbound.resolveGroupTopicReplyAnchor(lane)).resolves.toBeUndefined();
    expect(larkMocks.request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET', url: 'open-apis/im/v1/messages/om_anchor', signal: expect.any(AbortSignal),
    });
    expect(larkMocks.list).not.toHaveBeenCalled();
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('verifies the saved root once after restart without using the latest reply', async () => {
    const readBindingCreatedAt = vi.fn(async () => 1);
    outbound.pushReplyAnchor(lane, 'om_trigger', anchor.message_id);
    outbound.advanceRoundAnchor(lane);
    outbound.pushReplyAnchor(lane, 'om_new_reply');
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(creds);
      larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ ...anchor, root_id: anchor.message_id }] } });
      await expect(outbound.resolveGroupTopicReplyAnchor(lane, undefined, readBindingCreatedAt)).resolves.toBe(anchor.message_id);
    });
    expect(readBindingCreatedAt).not.toHaveBeenCalled();
    expect(larkMocks.request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET', url: 'open-apis/im/v1/messages/om_anchor', signal: expect.any(AbortSignal),
    });
    expect(larkMocks.list).not.toHaveBeenCalled();
  });

  it('looks up a saved legacy topic once and verifies its saved reply after restart', async () => {
    const readBindingCreatedAt = async () => 1;
    const reply = { ...anchor, root_id: 'om_root' };
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [reply] } });
    await expect(outbound.resolveGroupTopicReplyAnchor(lane, undefined, readBindingCreatedAt)).resolves.toBe(anchor.message_id);
    expect(larkMocks.request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET', url: 'open-apis/im/v1/messages',
      params: { container_id_type: 'thread', container_id: anchor.thread_id, page_size: 1 },
      signal: expect.any(AbortSignal), retryHistoryToken: false,
    });

    larkMocks.request.mockClear();
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(creds);
      larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [reply] } });
      await expect(outbound.resolveGroupTopicReplyAnchor(lane, undefined, readBindingCreatedAt)).resolves.toBe(anchor.message_id);
    });
    expect(larkMocks.request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET', url: 'open-apis/im/v1/messages/om_anchor', signal: expect.any(AbortSignal),
    });
  });

  it.each(['permission denied', 'network error'] as const)(
    'retries a legacy lookup in the next delivery after %s and saves the recovered position',
    async failure => {
      const opts = { verifyGroupTopic: () => {}, readTopicBindingCreatedAt: async () => 1 };
      if (failure === 'permission denied') larkMocks.request.mockResolvedValueOnce({ code: 230027 });
      else larkMocks.request.mockRejectedValueOnce(new Error(failure));
      await expect(start(lane, 'scheduled text', opts)).rejects.toThrow('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
      expect(larkMocks.request).toHaveBeenCalledTimes(1);
      expect(larkMocks.reply).not.toHaveBeenCalled();
      expect(larkMocks.create).not.toHaveBeenCalled();

      const reply = { ...anchor, root_id: 'om_root' };
      await runInScope(createFeishuScope({ host }), async () => {
        outbound.bindClient(creds);
        larkMocks.request.mockClear().mockResolvedValueOnce({ code: 0, data: { items: [reply] } });
        await expect(outbound.resolveGroupTopicReplyAnchor(lane, undefined, opts.readTopicBindingCreatedAt))
          .resolves.toBe(anchor.message_id);
        expect(larkMocks.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          url: 'open-apis/im/v1/messages',
        }));

        larkMocks.request.mockClear().mockResolvedValueOnce({ code: 0, data: { items: [reply] } });
        await expect(outbound.resolveGroupTopicReplyAnchor(lane, undefined, opts.readTopicBindingCreatedAt))
          .resolves.toBe(anchor.message_id);
        expect(larkMocks.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          url: 'open-apis/im/v1/messages/om_anchor',
        }));
      });
    },
  );

  it.each(['empty topic', 'deleted root', 'deleted error'] as const)(
    'remembers %s as definitive across restart without sending or looking up again',
    async outcome => {
      const opts = { verifyGroupTopic: () => {}, readTopicBindingCreatedAt: async () => 1 };
      if (outcome === 'deleted error') {
        larkMocks.request.mockRejectedValueOnce({ response: { data: { code: 230110 } } });
      } else {
        const items = outcome === 'deleted root' ? [{ ...anchor, deleted: true, root_id: anchor.message_id }] : [];
        larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items, has_more: false } });
      }
      await expect(start(lane, 'scheduled text', opts)).rejects.toThrow('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
      await runInScope(createFeishuScope({ host }), async () => {
        outbound.bindClient(creds);
        await expect(start(lane, 'scheduled text', opts)).rejects.toThrow('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
      });
      expect(larkMocks.request).toHaveBeenCalledTimes(1);
      expect(larkMocks.reply).not.toHaveBeenCalled();
      expect(larkMocks.create).not.toHaveBeenCalled();
    },
  );

  it('keeps concurrent first deliveries from reading the same legacy topic twice', async () => {
    const requested = Promise.withResolvers<void>();
    const response = Promise.withResolvers<{ code: number; data: { items: unknown[] } }>();
    larkMocks.request.mockImplementationOnce(() => {
      requested.resolve();
      return response.promise;
    });
    const lookup = () => outbound.resolveGroupTopicReplyAnchor(lane, undefined, async () => 1);
    const first = lookup();
    await requested.promise;
    try {
      await expect(lookup()).resolves.toBeUndefined();
      expect(larkMocks.request).toHaveBeenCalledTimes(1);
    } finally {
      response.resolve({ code: 0, data: { items: [anchor] } });
      await expect(first).resolves.toBe(anchor.message_id);
    }
  });

  it('does not read history for a new binding even when its root is missing', async () => {
    const readBindingCreatedAt = async () => Date.now() + 1;
    await expect(outbound.resolveGroupTopicReplyAnchor(lane, undefined, readBindingCreatedAt)).resolves.toBeUndefined();
    expect(larkMocks.request).not.toHaveBeenCalled();
    expect(larkMocks.list).not.toHaveBeenCalled();
  });

  it('makes no requests for a different connection or binding generation', async () => {
    outbound.pushReplyAnchor(lane, 'om_trigger', anchor.message_id);
    await runInScope(createFeishuScope({ host, secretKeyPrefix: 'other:' }), async () => {
      outbound.bindClient(creds);
      await expect(outbound.resolveGroupTopicReplyAnchor(lane)).resolves.toBeUndefined();
    });
    stored.set('feishu_bot_card_binding', 'replacement');
    await expect(outbound.resolveGroupTopicReplyAnchor(lane)).resolves.toBeUndefined();
    expect(larkMocks.request).not.toHaveBeenCalled();
    expect(larkMocks.list).not.toHaveBeenCalled();
  });

  it('rejects a binding change during the single root check', async () => {
    outbound.pushReplyAnchor(lane, 'om_trigger', anchor.message_id);
    let current = true;
    larkMocks.request.mockImplementationOnce(async () => {
      current = false;
      return { code: 0, data: { items: [anchor] } };
    });
    await expect(outbound.resolveGroupTopicReplyAnchor(lane, () => {
      if (!current) throw new Error('CARD_ROUTE_CHANGED');
    })).rejects.toThrow('CARD_ROUTE_CHANGED');
    expect(larkMocks.request).toHaveBeenCalledTimes(1);
    expect(larkMocks.list).not.toHaveBeenCalled();
  });

  it('keeps scheduled text in the verified topic and never opens a group write for a missing anchor', async () => {
    await runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(creds);
      outbound.pushReplyAnchor(lane, 'om_trigger', anchor.message_id);
      larkMocks.request.mockRejectedValueOnce(new Error('message lookup denied'));
      await expect(start(lane, 'scheduled text', { verifyGroupTopic: () => {} })).rejects.toThrow('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
      expect(larkMocks.request).toHaveBeenCalledTimes(1);
      expect(larkMocks.list).not.toHaveBeenCalled();
      expect(larkMocks.reply).not.toHaveBeenCalled();
      expect(larkMocks.create).not.toHaveBeenCalled();

      larkMocks.request.mockClear();
      larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [anchor] } });
      larkMocks.reply.mockResolvedValueOnce({ data: { ...anchor, message_id: 'om_answer' } });
      const handle = await start(lane, 'scheduled text', { verifyGroupTopic: () => {} });
      expect(larkMocks.request).toHaveBeenCalledTimes(1);
      expect(larkMocks.reply).toHaveBeenCalledExactlyOnceWith({
        path: { message_id: anchor.message_id },
        data: expect.objectContaining({ msg_type: 'interactive', reply_in_thread: true }),
      });
      expect(larkMocks.create).not.toHaveBeenCalled();
      handle.close();
    });
  });
});

describe('private notification topic output', () => {
  const stored = new Map<string, string>();
  const host = { secrets: {
    readResult: (key: string) => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
    write: (key: string, value: string) => { stored.set(key, value); return true; },
  } } as IMHost;
  beforeEach(() => { vi.clearAllMocks(); stored.clear(); getScope().host = host; rebindFresh(); });

  it.each([true, false])('rejects explicit replies outside the requested topic before POST (plain=%s)', async plain => {
    larkMocks.getMessage.mockResolvedValueOnce({ data: { items: [
      { message_id: 'om_other', chat_id: 'oc_private', thread_id: 'omt_other' },
    ] } });
    await expect(outbound.sendProactiveText('g/oc_private/omt_private', 'topic answer', {
      plain, replyToMessageId: 'om_other', assertCurrent: () => undefined,
    })).rejects.toThrow();
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each(['wrong-chat', 'missing-thread', 'deleted', 'missing', 'rejected', 'network'] as const)(
    'fails closed when explicit topic reply lookup is %s', async shape => {
      const message = { message_id: 'om_anchor', chat_id: 'oc_private', thread_id: 'omt_private',
        ...(shape === 'wrong-chat' ? { chat_id: 'oc_other' } : {}),
        ...(shape === 'missing-thread' ? { thread_id: undefined } : {}),
        ...(shape === 'deleted' ? { deleted: true } : {}) };
      if (shape === 'network') larkMocks.getMessage.mockRejectedValueOnce(new Error('lookup failed'));
      else larkMocks.getMessage.mockResolvedValueOnce({ code: shape === 'rejected' ? 999 : 0,
        data: { items: shape === 'missing' ? [] : [message] } });
      await expect(outbound.sendProactiveText('feishu-topic:om_root:omt_private:oc_private', 'answer', {
        plain: true, replyToMessageId: 'om_anchor', assertCurrent: () => undefined,
      })).rejects.toThrow();
      expect(larkMocks.reply).not.toHaveBeenCalled();
      expect(larkMocks.create).not.toHaveBeenCalled();
    },
  );

  it.each(['revoked', 'rebound'] as const)('blocks topic replies when %s during lookup', async shape => {
    let revoked = false;
    larkMocks.getMessage.mockImplementationOnce(async () => {
      if (shape === 'revoked') revoked = true;
      else outbound.bindClient(otherCreds);
      return { data: { items: [{ message_id: 'om_anchor', chat_id: 'oc_private', thread_id: 'omt_private' }] } };
    });
    await expect(outbound.sendProactiveText('g/oc_private/omt_private', 'answer', {
      plain: true, replyToMessageId: 'om_anchor',
      assertCurrent: () => { if (revoked) throw new Error('Task stopped'); },
    })).rejects.toThrow();
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves explicit same-topic replies and verifies their receipts (plain=%s)', async plain => {
    const location = { chat_id: 'oc_private', thread_id: 'omt_private' };
    larkMocks.getMessage.mockResolvedValueOnce({ data: { items: [{ ...location, message_id: 'om_anchor' }] } });
    larkMocks.reply.mockResolvedValueOnce({ data: { ...location, message_id: 'om_answer' } });
    await expect(outbound.sendProactiveText('g/oc_private/omt_private', 'answer', {
      plain, replyToMessageId: 'om_anchor', assertCurrent: () => undefined,
    })).resolves.toEqual({ messageId: 'om_answer' });
    expect(larkMocks.reply).toHaveBeenCalledExactlyOnceWith({
      path: { message_id: 'om_anchor' }, data: expect.objectContaining({ reply_in_thread: true }),
    });
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each(['wrong-topic', 'lookup', 'unsupported'] as const)('enforces explicit topic reply receipts without fallback (%s)', async shape => {
    const location = { chat_id: 'oc_private', thread_id: 'omt_private' };
    larkMocks.getMessage.mockResolvedValueOnce({ data: { items: [{ ...location, message_id: 'om_anchor' }] } });
    larkMocks.reply.mockResolvedValueOnce({ code: shape === 'unsupported' ? 230072 : 0,
      data: shape === 'unsupported' ? { message_id: '' } : { message_id: 'om_answer' } });
    if (shape !== 'unsupported') larkMocks.getMessage.mockResolvedValueOnce({ data: { items: [{ ...location,
      message_id: 'om_answer', ...(shape === 'wrong-topic' ? { thread_id: 'omt_other' } : {}) }] } });
    const sending = outbound.sendProactiveText('feishu-topic:om_root:omt_private:oc_private', 'answer', {
      plain: false, replyToMessageId: 'om_anchor', assertCurrent: () => undefined,
    });
    if (shape === 'lookup') await expect(sending).resolves.toEqual({ messageId: 'om_answer' });
    else await expect(sending).rejects.toThrow();
    expect(larkMocks.reply).toHaveBeenCalledExactlyOnceWith({
      path: { message_id: 'om_anchor' }, data: expect.objectContaining({ reply_in_thread: true }),
    });
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps unknown writes across restart (accepted id: %s)', async hasReceipt => {
    const location = { message_id: 'om_answer', chat_id: 'oc_private', thread_id: 'omt_private' };
    const options = { threadTs: 'feishu-topic:om_root:omt_private:oc_private' };
    const enter = (run: () => Promise<void>) => runInScope(createFeishuScope({ host }), async () => {
      outbound.bindClient(creds);
      try { await run(); } finally { outbound.unbindClient(); }
    });
    if (hasReceipt) larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_answer' } });
    else larkMocks.reply.mockRejectedValueOnce(new Error('connection lost after POST'));
    larkMocks.getMessage.mockRejectedValueOnce(new Error('lookup unavailable'));
    await enter(async () => { await expect(outbound.sendText('ou_owner', 'sensitive-body-sentinel', options)).rejects.toThrow(); });
    expect([...stored.values()].join('')).not.toContain('sensitive-body-sentinel');
    larkMocks.getMessage.mockReset();
    larkMocks.getMessage.mockResolvedValue({ data: { items: [location] } });
    await enter(async () => {
      if (hasReceipt) await expect(outbound.sendText('ou_owner', 'sensitive-body-sentinel', options)).resolves.toEqual({ messageId: 'om_answer' });
      else await expect(outbound.sendText('ou_owner', 'sensitive-body-sentinel', options)).rejects.toThrow(/reconciliation/);
    });
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.create).not.toHaveBeenCalled();
    if (!hasReceipt) expect(larkMocks.getMessage).not.toHaveBeenCalled();
    larkMocks.reply.mockResolvedValueOnce({ data: { ...location, message_id: 'om_new_answer' } });
    await enter(async () => {
      await expect(outbound.sendText('ou_owner', 'a new response', options))
        .resolves.toEqual({ messageId: 'om_new_answer' });
      if (!hasReceipt) await expect(outbound.sendText('ou_owner', 'sensitive-body-sentinel', options))
        .rejects.toThrow(/reconciliation/);
    });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.create).not.toHaveBeenCalled();
    larkMocks.getMessage.mockReset();
  });

  it('keeps text, interactive cards and streaming openers on the explicit topic root', async () => {
    await outbound.sendText('ou_owner', 'first', { threadTs: 'om_notification_a' });
    await outbound.sendInteractive('ou_owner', { body: 'approval', buttons: [] }, {
      threadTs: 'om_notification_b', deliverToOwnerDm: true,
    });
    await outbound.sendCardRaw('ou_owner', { elements: [] }, { threadTs: 'om_notification_a' });
    expect(larkMocks.reply.mock.calls.map(([p]) => p.path)).toEqual([
      { message_id: 'om_notification_a' }, { message_id: 'om_notification_b' }, { message_id: 'om_notification_a' },
    ]);
    for (const [p] of larkMocks.reply.mock.calls) {
      expect(p.data).toEqual(expect.objectContaining({ reply_in_thread: true }));
    }
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each(['thrown', 'body'] as const)(
    'retries without reply_in_thread when Feishu rejects the topic reply (230072 %s, #9245)',
    async (shape) => {
      if (shape === 'thrown') {
        const err = new Error('reply in thread not supported') as Error & {
          response?: { data?: { code: number } };
        };
        err.response = { data: { code: 230072 } };
        larkMocks.reply.mockRejectedValueOnce(err);
      } else {
        larkMocks.reply.mockResolvedValueOnce({
          code: 230072,
          msg: 'reply in thread not supported',
          data: { message_id: '' },
        } as unknown as { data: { message_id: string } });
      }
      larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_plain_reply' } });
      const { messageId } = await outbound.sendText('ou_owner', '合并转发内容读取失败', {
        threadTs: 'om_merge_root',
      });
      expect(messageId).toBe('om_plain_reply');
      expect(larkMocks.reply).toHaveBeenCalledTimes(2);
      expect(larkMocks.reply.mock.calls[0]?.[0].data).toEqual(expect.objectContaining({ reply_in_thread: true }));
      expect(larkMocks.reply.mock.calls[1]?.[0].data).not.toHaveProperty('reply_in_thread');
      expect(larkMocks.reply.mock.calls[1]?.[0].path).toEqual({ message_id: 'om_merge_root' });
      expect(larkMocks.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['body', false],
    ['thrown', false],
    ['body', true],
    ['thrown', true],
  ] as const)('does not downgrade a known topic on 230072 (%s, pinned=%s)', async (shape, pinned) => {
    const lane = 'g/oc_topic_chat/omt_existing';
    outbound.pushPatchableOpener(lane, 'om_opener', 'om_trigger');
    outbound.claimPatchableOpener(lane);
    expect(outbound.rearmAnchorToTrigger(lane, 'om_opener')).toBe(true);
    if (shape === 'body') {
      larkMocks.reply.mockResolvedValueOnce({ code: 230072, data: { message_id: '' } } as never);
    } else {
      larkMocks.reply.mockRejectedValueOnce(Object.assign(new Error('unsupported'), { code: 230072 }));
    }
    const replyTo = pinned ? outbound.advanceRoundAnchor(lane) ?? undefined : undefined;
    if (pinned) expect(replyTo).toEqual({ messageId: 'om_trigger', replyInThread: true });
    await expect(outbound.sendCardRaw(lane, { body: 'topic answer' }, { replyTo })).rejects.toThrow();
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.reply.mock.calls[0]?.[0].data).toHaveProperty('reply_in_thread', true);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it.each(['receipt', 'lookup', 'wrong-topic', 'wrong-chat', 'missing', 'unsupported'] as const)(
    'verifies private topic delivery without a second POST (%s)', async shape => {
      const location = { message_id: 'om_answer', chat_id: 'oc_private', thread_id: 'omt_private' };
      larkMocks.reply.mockResolvedValueOnce(shape === 'unsupported'
        ? { code: 230072, data: { message_id: '' } } as never
        : { data: shape === 'receipt' ? location : { message_id: 'om_answer' } });
      larkMocks.getMessage.mockResolvedValueOnce({ data: { items: shape === 'missing' ? [] : [
        { ...location, ...(shape === 'wrong-topic' ? { thread_id: 'omt_other' } : {}),
          ...(shape === 'wrong-chat' ? { chat_id: 'oc_other' } : {}) },
      ] } });
      const result = outbound.sendText('ou_owner', 'verification', {
        threadTs: 'feishu-topic:om_root:omt_private:oc_private',
      });
      if (shape === 'receipt' || shape === 'lookup') {
        await expect(result).resolves.toEqual({ messageId: 'om_answer' });
      } else {
        await expect(result).rejects.toThrow();
        if (shape !== 'unsupported') {
          await expect(outbound.sendText('ou_owner', 'verification', {
            threadTs: 'feishu-topic:om_root:omt_private:oc_private',
          })).rejects.toThrow(/reconciliation/);
        }
      }
      expect(larkMocks.reply).toHaveBeenCalledTimes(1);
      expect(larkMocks.reply.mock.calls[0]?.[0]).toMatchObject({
        path: { message_id: 'om_root' }, data: { reply_in_thread: true },
      });
      expect(larkMocks.create).not.toHaveBeenCalled();
      expect(larkMocks.getMessage).toHaveBeenCalledTimes(shape === 'receipt' || shape === 'unsupported' ? 0 : shape === 'lookup' ? 1 : 2);
      larkMocks.getMessage.mockReset();
    },
  );

  it('rejects thread ids used as message ids without falling back to the main chat', async () => {
    await expect(outbound.sendText('ou_owner', 'hello', { threadTs: 'omt_thread' })).rejects.toThrow();
    expect(larkMocks.create).not.toHaveBeenCalled();
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  it('remembers a rejected topic root and replies directly next time (#9313)', async () => {
    larkMocks.reply.mockResolvedValueOnce({
      code: 230072,
      msg: 'reply in thread not supported',
      data: { message_id: '' },
    } as unknown as { data: { message_id: string } });
    larkMocks.reply.mockResolvedValue({ data: { message_id: 'om_plain_reply' } });

    await outbound.sendText('ou_owner', '第一条', { threadTs: 'om_merge_root' });
    await outbound.sendText('ou_owner', '第二条', { threadTs: 'om_merge_root' });

    expect(larkMocks.reply).toHaveBeenCalledTimes(3);
    expect(larkMocks.reply.mock.calls[0]?.[0].data).toEqual(expect.objectContaining({ reply_in_thread: true }));
    expect(larkMocks.reply.mock.calls[1]?.[0].data).not.toHaveProperty('reply_in_thread');
    expect(larkMocks.reply.mock.calls[2]?.[0].data).not.toHaveProperty('reply_in_thread');
    expect(larkMocks.reply.mock.calls[2]?.[0].path).toEqual({ message_id: 'om_merge_root' });
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('does not retry onto a replaced account after 230072 (#9313)', async () => {
    larkMocks.reply.mockImplementationOnce(async (payload) => {
      const data = payload.data as { reply_in_thread?: boolean };
      if (data.reply_in_thread) {
        outbound.unbindClient();
        outbound.bindClient(otherCreds);
        return { code: 230072, msg: 'reply in thread not supported', data: { message_id: '' } };
      }
      return { data: { message_id: 'om_should_not_send' } };
    });

    await expect(
      outbound.sendText('ou_owner', '合并转发内容读取失败', { threadTs: 'om_merge_root' }),
    ).rejects.toThrow(/account was replaced/);
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('does not let a replaced account poison the new account root cache (#9313)', async () => {
    larkMocks.reply.mockImplementationOnce(async (payload) => {
      const data = payload.data as { reply_in_thread?: boolean };
      if (data.reply_in_thread) {
        outbound.unbindClient();
        outbound.bindClient(otherCreds);
        return { code: 230072, msg: 'reply in thread not supported', data: { message_id: '' } };
      }
      return { data: { message_id: 'om_should_not_send' } };
    });
    larkMocks.reply.mockResolvedValue({ data: { message_id: 'om_new_account_reply' } });

    await expect(
      outbound.sendText('ou_owner', '旧账号的消息', { threadTs: 'om_merge_root' }),
    ).rejects.toThrow(/account was replaced/);

    larkMocks.reply.mockClear();
    await outbound.sendText('ou_owner', '新账号的消息', { threadTs: 'om_merge_root' });

    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.reply.mock.calls[0]?.[0].data).toEqual(expect.objectContaining({ reply_in_thread: true }));
    expect(larkMocks.create).not.toHaveBeenCalled();
  });
});
