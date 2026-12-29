import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const larkMocks = vi.hoisted(() => {
  const routes: string[] = [];
  const create = vi.fn(async (payload: { params: unknown; data: { receive_id: string; content: string } }) => {
    routes.push(`chat:${payload.data.receive_id}`);
    return { data: { message_id: 'om_created' } };
  });
  const reply = vi.fn(async (
    payload: { path: { message_id: string }; data: unknown },
  ): Promise<{ code?: number; data?: { message_id?: string } }> => {
    routes.push(payload.path.message_id);
    return { data: { message_id: 'om_replied' } };
  });
  const patch = vi.fn(async (): Promise<{ code?: number; msg?: string; data?: object }> => ({ data: {} }));
  const deleteMessage = vi.fn(async () => ({ data: {} }));
  const getMessage = vi.fn(async () => ({ data: { items: [] } }));
  const list = vi.fn(async () => ({ code: 0, data: { items: [] } }));
  const request = vi.fn(async () => ({ code: 0 }));
  return { routes, create, reply, patch, deleteMessage, getMessage, list, request };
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
      file: { create: vi.fn() },
    };
  },
  WSClient: class {
    private readonly onReady?: () => void;

    constructor(options: { onReady?: () => void }) {
      this.onReady = options.onReady;
    }

    async start(): Promise<void> {
      this.onReady?.();
    }

    close(): void {}
  },
  EventDispatcher: class {
    register(): this {
      return this;
    }
  },
  LoggerLevel: { info: 'info' },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.mock('../ownerGuard.js', () => ({
  firstAllowed: vi.fn(() => 'ou_owner'),
  check: vi.fn(() => true),
}));

vi.mock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));

import { FeishuIM } from '../index.js';
import * as outbound from '../outbound.js';
import * as wsClient from '../wsClient.js';
import { messages } from '../messages.js';
import { runInScope } from '../moduleScope.js';
import type { RichChannelIM } from '../../channelIM.js';
import type { IMHost } from '../../types.js';

const creds = { appId: 'cli_round_test', appSecret: 'secret', service: 'feishu' as const };
const otherCreds = { appId: 'cli_round_other', appSecret: 'secret', service: 'feishu' as const };
const lane = 'g/oc_round';

let resultOnly = false;
const im = new FeishuIM({ paths: { feishuMediaDir: '' } } as IMHost, {
  ipc: false,
  resultOnlyReplies: () => resultOnly,
});
const turns = im as unknown as Pick<RichChannelIM, 'beginOutboundTurn' | 'endOutboundTurn' | 'startStreamingText'>;

function inScope<T>(fn: () => T): T {
  return runInScope(im.scope, fn);
}

function receive(messageId: string): void {
  inScope(() => outbound.pushReplyAnchor(lane, messageId));
}

function begin(messageId?: string): string | undefined {
  return turns.beginOutboundTurn?.(lane, messageId);
}

function end(token: string | undefined): void {
  if (token !== undefined) turns.endOutboundTurn?.(token);
}

async function answer(token: string | undefined, text: string): Promise<void> {
  const handle = await turns.startStreamingText(lane, undefined, token !== undefined ? { turn: token } : undefined);
  await handle.finalize(text);
}

function routes(): string[] {
  return [...larkMocks.routes];
}

async function startFailedUpdate() {
  receive('om_a');
  receive('om_b');
  const a = begin('om_a');
  const b = begin('om_b');
  const handle = await turns.startStreamingText(lane, undefined, a !== undefined ? { turn: a } : undefined);
  larkMocks.patch.mockRejectedValueOnce(new Error('patch failed'));
  return { a, b, handle };
}

describe('feishu group round reply anchors', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    larkMocks.routes.length = 0;
    resultOnly = false;
    const status = await inScope(() => {
      outbound.unbindClient();
      outbound.forgetBoundAccount();
      return wsClient.start(creds, { announceLifecycle: false });
    });
    expect(status).toBe('connected');
  });

  afterEach(async () => {
    await inScope(() => wsClient.stop({ announceOffline: false, reason: 'test-cleanup' }));
  });

  it.each([false, true])(
    'replies to each question after a round that produced no card (resultOnly=%s)',
    async (onlyResult) => {
      resultOnly = onlyResult;
      for (const id of ['om_a', 'om_b', 'om_c', 'om_d']) receive(id);

      const a = begin('om_a');
      await answer(a, 'answer a');
      end(a);

      const b = begin('om_b');
      end(b);

      const c = begin('om_c');
      await answer(c, 'answer c');
      end(c);

      const d = begin('om_d');
      await answer(d, 'answer d');
      end(d);

      expect(routes()).toEqual(['om_a', 'om_c', 'om_d']);
    },
  );

  it.each([false, true])(
    'keeps overlapping rounds on their own questions when the later one answers first (resultOnly=%s)',
    async (onlyResult) => {
      resultOnly = onlyResult;
      receive('om_a');
      receive('om_b');
      const a = begin('om_a');
      const b = begin('om_b');

      await answer(b, 'answer b');
      await answer(a, 'answer a');
      end(b);
      end(a);

      expect(routes()).toEqual(['om_b', 'om_a']);
    },
  );

  it('does not borrow a queued question for a round without a verified anchor', async () => {
    receive('om_c');
    const unknown = begin('om_never_received');
    await answer(unknown, 'unanchored answer');
    end(unknown);
    const control = begin();
    await answer(control, 'control reply');
    end(control);

    const c = begin('om_c');
    await answer(c, 'answer c');
    end(c);

    expect(routes()).toEqual(['chat:oc_round', 'chat:oc_round', 'om_c']);
  });

  it('does not bind a question that arrived in another group', async () => {
    inScope(() => outbound.pushReplyAnchor('g/oc_other', 'om_other'));
    receive('om_c');
    const foreign = begin('om_other');
    await answer(foreign, 'foreign answer');
    end(foreign);
    const c = begin('om_c');
    await answer(c, 'answer c');
    end(c);

    expect(routes()).toEqual(['chat:oc_round', 'om_c']);
  });

  it('keeps the text fallback of a round whose card failed off the next question', async () => {
    receive('om_b');
    receive('om_c');
    const b = begin('om_b');
    const c = begin('om_c');
    larkMocks.reply.mockRejectedValueOnce(new Error('card rejected'));
    await expect(turns.startStreamingText(lane, undefined, b !== undefined ? { turn: b } : undefined)).rejects.toThrow();
    end(b);
    await im.sendText(lane, 'fallback answer b');
    await answer(c, 'answer c');
    end(c);

    expect(routes()).toEqual(['chat:oc_round', 'om_c']);
  });

  it('does not reuse a round binding after the connected account changes', async () => {
    receive('om_a');
    const a = begin('om_a');
    inScope(() => {
      outbound.unbindClient();
      outbound.bindClient(otherCreds);
    });
    receive('om_e');

    await answer(a, 'stale answer');
    end(a);
    const e = begin('om_e');
    await answer(e, 'answer e');
    end(e);

    expect(routes()).toEqual(['chat:oc_round', 'om_e']);
  });

  it('sends a later segment of the same round to the group instead of the next question', async () => {
    receive('om_a');
    receive('om_b');
    const a = begin('om_a');
    const b = begin('om_b');

    await answer(a, 'first segment');
    await answer(a, 'second segment');
    end(a);
    await answer(b, 'answer b');
    end(b);

    expect(routes()).toEqual(['om_a', 'chat:oc_round', 'om_b']);
  });

  it('rebuilds a final card whose update failed as a reply to its own question', async () => {
    receive('om_a');
    receive('om_b');
    const a = begin('om_a');
    const b = begin('om_b');
    const handle = await turns.startStreamingText(lane, undefined, a !== undefined ? { turn: a } : undefined);
    larkMocks.patch.mockRejectedValueOnce(new Error('patch failed'));
    await handle.finalize('answer a');
    end(a);
    await answer(b, 'answer b');
    end(b);

    expect(routes()).toEqual(['om_a', 'om_a', 'om_b']);
  });

  it.each([
    { code: 230011, thrown: false, resend: true },
    { code: 230011, thrown: true, resend: true },
    { code: 230110, thrown: false, resend: true },
    { code: 230110, thrown: true, resend: true },
    { code: 230050, thrown: false, resend: false },
    { code: 230050, thrown: true, resend: false },
    { code: 230110, thrown: false, resend: false, receipt: 'om_uncertain' },
    { code: 230110, thrown: true, resend: false, receipt: 'om_uncertain' },
  ])('only rebuilds once in the original group for a missing question ($code, thrown=$thrown, resend=$resend)', async ({
    code, thrown, resend, receipt,
  }) => {
    const { a, b, handle } = await startFailedUpdate();
    const rejection = { code, data: { message_id: receipt } };
    if (thrown) larkMocks.reply.mockRejectedValueOnce({ response: { data: rejection } });
    else larkMocks.reply.mockResolvedValueOnce(rejection);
    await handle.finalize('answer a');
    end(a);
    await answer(b, 'answer b');
    end(b);

    expect(larkMocks.reply.mock.calls.map(([payload]) => payload.path.message_id)).toEqual(['om_a', 'om_a', 'om_b']);
    const sends = larkMocks.create.mock.calls.map(([payload]) => payload.data);
    expect(sends.filter((data) => data.content.includes('answer a')).map((data) => data.receive_id))
      .toEqual(resend ? ['oc_round'] : []);
    if (resend) {
      expect(sends).toHaveLength(1);
      expect(sends[0]!.content).not.toContain(messages.streaming.deliveryFailed);
    }
  });

  it('does not resend a group answer after an ambiguous timeout', async () => {
    const { a, b, handle } = await startFailedUpdate();
    larkMocks.reply.mockRejectedValueOnce(new Error('timeout'));
    await handle.finalize('answer a');
    end(a);
    end(b);
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.create.mock.calls.some(([payload]) => payload.data.content.includes('answer a'))).toBe(false);
  });

  it('does not resend a group answer when Feishu accepts the reply without returning a message id', async () => {
    const { a, b, handle } = await startFailedUpdate();
    larkMocks.reply.mockResolvedValueOnce({ code: 0, data: {} });
    await handle.finalize('answer a');
    end(a);
    end(b);
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.create.mock.calls.some(([payload]) => payload.data.content.includes('answer a'))).toBe(false);
  });

  it('sends the rebuilt answer to the group at most once when the fallback post times out', async () => {
    const { a, b, handle } = await startFailedUpdate();
    larkMocks.reply.mockRejectedValueOnce({ response: { data: { code: 230011 } } });
    larkMocks.create.mockRejectedValueOnce(new Error('timeout'));
    await handle.finalize('answer a');
    end(a);
    end(b);
    const answers = larkMocks.create.mock.calls
      .map(([payload]) => payload.data)
      .filter((data) => data.content.includes('answer a'));
    expect(answers.map((data) => data.receive_id)).toEqual(['oc_round']);
  });

  it('does not resend through a new account if the question disappears during a reply', async () => {
    const { a, b, handle } = await startFailedUpdate();
    larkMocks.reply.mockImplementationOnce(async () => {
      inScope(() => {
        outbound.unbindClient();
        outbound.bindClient(otherCreds);
      });
      throw { response: { data: { code: 230110 } } };
    });
    await handle.finalize('answer a');
    end(a);
    end(b);
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('answers on its own question when the card starts after the round closed', async () => {
    receive('om_a');
    receive('om_b');
    const a = begin('om_a');
    end(a);
    await answer(a, 'media answer');
    const b = begin('om_b');
    await answer(b, 'answer b');
    end(b);

    expect(routes()).toEqual(['om_a', 'om_b']);
  });
});
