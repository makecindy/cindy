import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFeishuIM, type FeishuIM, type IMHost } from '@cindy/im';
import type { InteractionDecision, InteractionRequest, InteractionResolver } from '@cindy/maker-core';
import { findImQuestionReply, IM_QUESTION_TIMEOUT_MS, presentImQuestion } from '../questionPresentation';
import { beginInteractionRoute, installDesktopInteractionHandler } from '../../../maker-ipc/interactionRouter';

type Handler = (data: unknown) => Promise<unknown>;

const sdk = vi.hoisted(() => ({
  dispatchers: [] as Array<Record<string, Handler>>,
  failing: new Map<string, string>(),
  sockets: [] as Array<{ onReady?: () => void; onError?: (error: Error) => void; logger?: { info(line: string): void } }>,
  holding: false,
  sent: [] as string[],
}));

vi.mock('../../../../../../../packages/lizi-im/src/feishu/sdk.ts', () => {
  const fake = {
    WSClient: class {
      constructor(private options: { appId: string; onReady?: () => void; onError?: (error: Error) => void }) {
        sdk.sockets.push(options);
      }
      start = async () => {
        const failure = sdk.failing.get(this.options.appId);
        if (failure) this.options.onError?.(new Error(failure));
        else if (!sdk.holding) this.options.onReady?.();
      };
      close = () => {};
    },
    EventDispatcher: class {
      register(handlers: Record<string, Handler>) {
        sdk.dispatchers.push(handlers);
        return this;
      }
    },
    Client: class {
      tokenManager = { getTenantAccessToken: async () => '' };
      request = async () => ({});
      im = {
        v1: {
          message: {
            create: async (request: { data: { content: string } }) => {
              sdk.sent.push(request.data.content);
              return { code: 0, data: { message_id: sentQuestionId(sdk.sent.length - 1) } };
            },
            patch: async () => ({ code: 0 }),
          },
        },
      };
    },
    LoggerLevel: { info: 'info' },
    Domain: { Feishu: 'feishu', Lark: 'lark' },
    CTenantAccessToken: 'token',
    defaultHttpInstance: {},
  };
  return { getFeishuSdk: () => fake, loadFeishuSdk: async () => fake };
});

const OWNER = 'ou_owner';
const sentQuestionId = (index: number) => index === 0 ? 'om_question' : `om_question_${index + 1}`;
const secrets = new Map<string, string>();
const host = {
  secrets: {
    isAvailable: () => true,
    read: (key: string) => secrets.get(key) ?? null,
    write: (key: string, value: string) => (secrets.set(key, value), true),
    remove: (key: string) => void secrets.delete(key),
  },
  ipc: { handle: () => {}, broadcast: () => {}, throwIpcError: () => { throw new Error('ipc'); } },
  createLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
  }),
} as unknown as IMHost;

let im: FeishuIM;
let answer: ReturnType<typeof vi.fn>;
let settle: (decision: InteractionDecision) => void;

const connectAs = (appId: string, service: 'feishu' | 'lark' = 'feishu') =>
  im.saveCredentials({ appId, appSecret: `${appId}-secret`, service, ownerOpenId: OWNER });

const flush = () => new Promise((resolve) => setImmediate(resolve));

const question = (requestId: string) => ({
  kind: 'ask_user_question' as const,
  requestId,
  questions: [{ question: 'Go?', options: [{ label: 'Yes' }] }],
});

const present = (controls: { answer: ReturnType<typeof vi.fn>; settled: Promise<InteractionDecision> }) =>
  presentImQuestion({
    output: { kind: 'rich-card', im } as never,
    lane: OWNER,
    respondent: OWNER,
    request: question('q'),
    controls,
    current: () => true,
    warn: vi.fn(),
  });

function findTypedReply(via: 'quote' | 'code', index: number) {
  const code = sdk.sent[index]!.match(/Q[0-9a-f]{8}/)![0];
  return findImQuestionReply(im, {
    senderId: OWNER,
    text: via === 'code' ? `${code} 1` : '1',
    ...(via === 'quote' ? { replyContext: { messageId: sentQuestionId(index), author: 'Cindy', text: '', isBot: true } } : {}),
  });
}

async function typeReply(via: 'quote' | 'code', index = 0) {
  await findTypedReply(via, index)?.();
  await flush();
}

async function tryEveryWayToAnswer(index = 0) {
  await press(index);
  await typeReply('quote', index);
  await typeReply('code', index);
}

async function press(index = 0) {
  const buttonId = sdk.sent[index]!.match(/aq:[0-9a-f-]+:0:0:0/)![0];
  await sdk.dispatchers.at(-1)!['card.action.trigger']({
    operator: { open_id: OWNER },
    context: { open_message_id: sentQuestionId(index), open_chat_id: 'oc_chat' },
    action: { value: { id: buttonId } },
  });
  await flush();
}

beforeEach(async () => {
  secrets.clear();
  sdk.dispatchers.length = 0;
  sdk.sent.length = 0;
  sdk.sockets.length = 0;
  sdk.failing.clear();
  sdk.holding = false;
  answer = vi.fn();
  im = createFeishuIM(host, {
    ipc: false,
    registerAsDefault: false,
    secretKeyPrefix: 'question_',
    shouldAnnounceLifecycle: () => false,
  });
  await connectAs('cli_a');
});
afterEach(async () => {
  settle?.({ kind: 'ask_user_question', answers: {} });
  await im.dispose();
});

describe('a pending Feishu question across connection changes', () => {
  beforeEach(async () => {
    await present({ answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) });
  });

  it('is answered once by a double click', async () => {
    await press();
    await press();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('can still be answered, once, after a manual reconnect', async () => {
    await im.reconnect();
    await press();
    await press();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('stays unanswerable while the reconnect is still in progress', async () => {
    sdk.holding = true;
    const before = sdk.sockets.length;
    const reconnecting = im.reconnect();
    await vi.waitFor(() => expect(sdk.sockets.length).toBe(before + 1));
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
    sdk.sockets.at(-1)!.onReady!();
    await reconnecting;
    await press();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('can still be answered when a later reconnect succeeds after a failed one', async () => {
    sdk.failing.set('cli_a', 'refused');
    expect((await im.reconnect()).verdict).toBe('error');
    await press();
    expect(answer).not.toHaveBeenCalled();
    sdk.failing.clear();
    await im.reconnect();
    await press();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['fails to connect', 'refused', 'error'],
    ['hits a connection conflict', 'exceed_conn_limit', 'conflict'],
  ])('can still be answered, once, after a new account %s and the previous one returns', async (_case, failure, verdict) => {
    sdk.failing.set('cli_b', failure);
    expect((await connectAs('cli_b')).verdict).toBe(verdict);
    await press();
    expect(answer).not.toHaveBeenCalled();
    await connectAs('cli_a');
    await press();
    await press();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it.each(['quote', 'code'] as const)('can still be answered by a %s reply after a manual reconnect', async (via) => {
    await im.reconnect();
    await typeReply(via);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('cannot be answered after the same app id connected on the other service, even once it returns', async () => {
    expect((await connectAs('cli_a', 'lark')).verdict).toBe('connected');
    await tryEveryWayToAnswer();
    await connectAs('cli_a');
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after another account connected, even once the first returns', async () => {
    await connectAs('cli_b');
    await connectAs('cli_a');
    await press();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after the credentials were cleared and saved again', async () => {
    await im.clearCredentials();
    await connectAs('cli_a');
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after a failed switch followed by clearing the credentials', async () => {
    sdk.failing.set('cli_b', 'refused');
    await connectAs('cli_b');
    await im.clearCredentials();
    await connectAs('cli_a');
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after the host paused the channel', async () => {
    await im.pause();
    await im.reconnect();
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after a failed switch followed by the host pausing the channel', async () => {
    sdk.failing.set('cli_b', 'refused');
    await connectAs('cli_b');
    await im.pause();
    await connectAs('cli_a');
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after a socket error that no reconnect asked for', async () => {
    const socket = sdk.sockets.at(-1)!;
    socket.onError!(new Error('refused'));
    socket.onReady!();
    expect(im.getStatus().kind).toBe('connected');
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered once it was settled elsewhere, reconnect or not', async () => {
    settle({ kind: 'ask_user_question', answers: {} });
    await im.reconnect();
    await press();
    expect(answer).not.toHaveBeenCalled();
  });

  it('cannot be answered after the channel is disposed', async () => {
    await im.dispose();
    await press();
    expect(answer).not.toHaveBeenCalled();
  });
});

describe('a Feishu question asked while the socket was still reconnecting', () => {
  it('takes no answer between a recoverable failure and the recovery, then exactly one', async () => {
    sdk.sockets.at(-1)!.logger!.info('reconnect');
    expect(im.getStatus().kind).toBe('connecting');
    await present({ answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) });
    expect(sdk.sent).toHaveLength(1);
    sdk.failing.set('cli_a', 'refused');
    expect((await im.reconnect()).verdict).toBe('error');
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
    sdk.failing.clear();
    await im.reconnect();
    await press();
    await press();
    expect(answer).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  { target: 'a different app id', appId: 'cli_b', service: 'feishu' },
  { target: 'the same app id on Lark', appId: 'cli_a', service: 'lark' },
] as const)('a question sent while switching to $target', ({ appId, service }) => {
  let switching: ReturnType<typeof connectAs>;

  beforeEach(async () => {
    sdk.holding = true;
    const socketCount = sdk.sockets.length;
    switching = connectAs(appId, service);
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(socketCount + 1));
    expect(im.getStatus().kind).toBe('connecting');
    await present({ answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) });
    expect(sdk.sent).toHaveLength(1);
  });

  async function failSwitch() {
    sdk.sockets.at(-1)!.onError!(new Error('refused'));
    expect((await switching).verdict).toBe('error');
    sdk.holding = false;
    await tryEveryWayToAnswer();
    expect(answer).not.toHaveBeenCalled();
  }

  const answerThrough = {
    button: press,
    quote: () => typeReply('quote'),
    code: () => typeReply('code'),
  };

  describe.each(['button', 'quote', 'code'] as const)('answering by %s', (via) => {
    it.each(['first connection', 'retry after failure'] as const)('ignores an early answer before the %s', async (outcome) => {
      expect(im.getStatus()).toEqual({ kind: 'connecting' });
      await answerThrough[via]();
      expect(answer).not.toHaveBeenCalled();

      if (outcome === 'first connection') {
        sdk.sockets.at(-1)!.onReady!();
        expect((await switching).verdict).toBe('connected');
      } else {
        await failSwitch();
        expect((await im.reconnect()).verdict).toBe('connected');
      }
      expect(im.getStatus()).toEqual({ kind: 'connected', appId });
      expect(im.getService()).toBe(service);
      await answerThrough[via]();
      expect(answer).toHaveBeenCalledTimes(1);
      await tryEveryWayToAnswer();
      expect(answer).toHaveBeenCalledTimes(1);
    });

    it('accepts one answer if the target connects on the first attempt', async () => {
      sdk.sockets.at(-1)!.onReady!();
      expect((await switching).verdict).toBe('connected');
      expect(im.getStatus()).toMatchObject({ kind: 'connected', appId });
      expect(im.getService()).toBe(service);

      await answerThrough[via]();
      expect(answer).toHaveBeenCalledTimes(1);
      await tryEveryWayToAnswer();
      expect(answer).toHaveBeenCalledTimes(1);
    });

    it('accepts one answer if a retry connects the target after failure', async () => {
      await failSwitch();
      expect((await im.reconnect()).verdict).toBe('connected');
      expect(im.getStatus()).toMatchObject({ kind: 'connected', appId });
      expect(im.getService()).toBe(service);

      await answerThrough[via]();
      expect(answer).toHaveBeenCalledTimes(1);
      await tryEveryWayToAnswer();
      expect(answer).toHaveBeenCalledTimes(1);
    });

    it('rejects the target question if the original account reconnects after failure', async () => {
      await failSwitch();
      expect((await connectAs('cli_a')).verdict).toBe('connected');
      expect(im.getStatus()).toMatchObject({ kind: 'connected', appId: 'cli_a' });
      expect(im.getService()).toBe('feishu');

      try {
        await answerThrough[via]();
      } finally {
        expect(answer).not.toHaveBeenCalled();
      }
    });
  });
});

describe('questions sent by two Feishu accounts during the same switch', () => {
  it.each(['original account', 'target account'] as const)('only resumes the question for the %s', async (recovered) => {
    const original = { answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) };
    const target = { answer: vi.fn(), settled: Promise.withResolvers<InteractionDecision>() };
    await present(original);
    sdk.holding = true;
    const socketCount = sdk.sockets.length;
    const switching = connectAs('cli_b');
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(socketCount + 1));
    try {
      await present({ answer: target.answer, settled: target.settled.promise });
      expect(sdk.sent).toHaveLength(2);
      sdk.sockets.at(-1)!.onError!(new Error('refused'));
      expect((await switching).verdict).toBe('error');
      await tryEveryWayToAnswer(0);
      await tryEveryWayToAnswer(1);
      expect(original.answer).not.toHaveBeenCalled();
      expect(target.answer).not.toHaveBeenCalled();

      sdk.holding = false;
      const returnsOriginal = recovered === 'original account';
      const result = await (returnsOriginal ? connectAs('cli_a') : im.reconnect());
      expect(result.verdict).toBe('connected');
      expect(im.getStatus()).toEqual({ kind: 'connected', appId: returnsOriginal ? 'cli_a' : 'cli_b' });
      const liveIndex = returnsOriginal ? 0 : 1;
      const live = returnsOriginal ? original : target;
      const retired = returnsOriginal ? target : original;
      await press(liveIndex);
      expect(live.answer).toHaveBeenCalledTimes(1);
      try {
        await tryEveryWayToAnswer(1 - liveIndex);
      } finally {
        expect(retired.answer).not.toHaveBeenCalled();
      }
      await tryEveryWayToAnswer(liveIndex);
      expect(live.answer).toHaveBeenCalledTimes(1);
    } finally {
      target.settled.resolve({ kind: 'ask_user_question', answers: {} });
    }
  });
});

describe('Feishu question delivery and deferred replies', () => {
  it('does not send from an unknown account', async () => {
    await im.pause();
    const send = vi.spyOn(im, 'sendInteractiveCard').mockResolvedValue({ messageId: 'om_unknown' });
    const controls = { answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) };
    try {
      await expect(present(controls)).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
    }
  });

  it.each(['quote', 'code'] as const)('rejects a matching %s reply deferred until another account connects', async (via) => {
    await present({ answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) });
    const reply = findTypedReply(via, 0);
    expect(reply).toBeTypeOf('function');
    expect((await connectAs('cli_b')).verdict).toBe('connected');
    try {
      await expect(reply!()).resolves.toBe(false);
    } finally {
      expect(answer).not.toHaveBeenCalled();
    }
  });

  it('rejects a deferred reply once the question is settled elsewhere on the same account', async () => {
    await present({ answer, settled: new Promise<InteractionDecision>((resolve) => { settle = resolve; }) });
    const reply = findTypedReply('code', 0);
    expect(reply).toBeTypeOf('function');
    settle({ kind: 'ask_user_question', answers: {} });
    await flush();
    await expect(reply!()).resolves.toBe(false);
    expect(answer).not.toHaveBeenCalled();
  });
});

describe('a blocking Feishu question whose previous account never returns', () => {
  it('ends on the existing timeout', async () => {
    let listener!: InteractionResolver;
    const session = { id: 'session-1', setInteractionListener: (next: InteractionResolver | null) => { listener = next!; } };
    const cancel = vi.fn();
    const decide = vi.fn();
    installDesktopInteractionHandler(session, () => new Promise(() => {}), cancel, decide);
    const lease = beginInteractionRoute(session, {
      route: { sessionId: session.id, turnId: 'turn-1', origin: { kind: 'im', channel: 'feishu' },
        interactionSurface: 'channel-card', questionTimeoutMs: IM_QUESTION_TIMEOUT_MS,
        presentQuestion: (_request, controls) => present(controls as never),
      }, handle: vi.fn(),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = listener(question('blocking') as InteractionRequest);
      let settled = false;
      void result.then(() => { settled = true; });
      await flush();
      expect(sdk.sent).toHaveLength(1);
      sdk.failing.set('cli_b', 'refused');
      await connectAs('cli_b');
      await vi.advanceTimersByTimeAsync(IM_QUESTION_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ kind: 'ask_user_question', dismissed: true });
      await connectAs('cli_a');
      await press();
      expect(decide).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      lease.release();
    }
  });
});

describe('the shared question layer', () => {
  async function open(initial = 'cli_a', boundAccount?: string) {
    let click!: (event: unknown) => void;
    let change: ((status: unknown) => void) | undefined;
    let status: unknown = { kind: 'connected', appId: initial };
    const controls = { answer: vi.fn(), settled: new Promise<InteractionDecision>(() => {}) };
    let buttonId = '';
    const channel = {
      ...(boundAccount && { getQuestionAccountKey: () => boundAccount }),
      getStatus: () => status,
      onStatusChange: (handler: (next: unknown) => void) => { change = handler; return () => { change = undefined; }; },
      onCardAction: (handler: typeof click) => { click = handler; return () => { click = () => {}; }; },
      sendInteractiveCard: async (_lane: string, spec: { buttons: Array<{ id: string }> }) => {
        buttonId = spec.buttons[0]!.id;
        return { messageId: 'm1' };
      },
      updateInteractiveCard: async () => {},
    };
    await presentImQuestion({
      output: { kind: 'rich-card', im: channel } as never,
      lane: 'lane', respondent: 'alice', request: question('q'),
      controls, current: () => true, warn: vi.fn(),
    });
    return {
      controls,
      emit: (next: unknown, account?: string) => {
        if (account !== undefined) boundAccount = account;
        status = next;
        change?.(next);
      },
      press: async () => {
        click({ messageId: 'm1', senderId: 'lane', actorId: 'alice', buttonId, payload: {} });
        await flush();
      },
    };
  }

  it.each([
    [{ kind: 'idle' }],
    [{ kind: 'offline', appId: 'cli_a' }],
    [{ kind: 'conflict', appId: 'cli_a' }],
    [{ kind: 'error', reason: 'x' }],
  ])('revokes at once on %o when the channel says nothing about recovery', async (lost) => {
    const f = await open();
    f.emit(lost);
    f.emit({ kind: 'connected', appId: 'cli_a' });
    await f.press();
    expect(f.controls.answer).not.toHaveBeenCalled();
  });

  it('revokes when the channel reports another account without any disconnect', async () => {
    const f = await open();
    f.emit({ kind: 'connected', appId: 'cli_b' });
    f.emit({ kind: 'connected', appId: 'cli_a' });
    await f.press();
    expect(f.controls.answer).not.toHaveBeenCalled();
  });

  it('only pauses when the channel says the disconnect is recoverable', async () => {
    const f = await open('cli_a', 'feishu:cli_a');
    f.emit({ kind: 'idle', resumeKey: 'feishu:cli_a' });
    await f.press();
    expect(f.controls.answer).not.toHaveBeenCalled();
    f.emit({ kind: 'connecting' });
    await f.press();
    expect(f.controls.answer).not.toHaveBeenCalled();
    f.emit({ kind: 'connected', appId: 'cli_a', resumeKey: 'feishu:cli_a' });
    await f.press();
    expect(f.controls.answer).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another app id', 'cli_b', 'feishu:cli_b'],
    ['the same app id on another service', 'cli_a', 'lark:cli_a'],
  ])('revokes when a recoverable disconnect ends on %s', async (_case, appId, resumeKey) => {
    const f = await open('cli_a', 'feishu:cli_a');
    f.emit({ kind: 'idle', resumeKey: 'feishu:cli_a' });
    f.emit({ kind: 'connected', appId, resumeKey }, resumeKey);
    f.emit({ kind: 'connected', appId: 'cli_a', resumeKey: 'feishu:cli_a' }, 'feishu:cli_a');
    await f.press();
    expect(f.controls.answer).not.toHaveBeenCalled();
  });
});
