import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOOK_FEATURE_IM_QUESTIONS,
  HOOK_FEATURE_MESSAGE_OPS,
  HOOK_FEATURE_TELEGRAM_QUESTION_OPS,
  type HookMessage,
} from '@cindy/slack-hook-protocol';
import { SESSION_CLOSED_MID_TURN_MESSAGE, type InteractionDecision } from '@cindy/maker-core';
import type { ImOutputDriver, TextChannelIM } from '@cindy/im';
import { createHookDispatcher, type HookRunOutcome, type HookRunRequest, type HookSessionRunner } from '../../../hook-control/dispatcher';
import type { HookBindingStore } from '../../../hook-control/bindings';
import { createHookQuestionPublisher } from '../../../hook-control/questionPublisher';
import { createHookRequestLedger, type HookRequestLedger } from '../../../hook-control/requestLedger';
import { createMsgOpResultRouter } from '../../../hook-control/telegramMsgOp';
import { createTelegramNoticePublisher } from '../../../hook-control/telegramNoticeOps';
import { presentImQuestion } from '../questionPresentation';

afterEach(() => {
  vi.useRealTimers();
});

const SECRET_PROMPT = 'CONFIDENTIAL_API_TOKEN_PROMPT_9981';
const SECRET_OPTION = 'SECRET_OPTION_VALUE_7742';

async function flushMicrotasks(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function makeHookRequest(delivery?: 'async') {
  return {
    kind: 'ask_user_question' as const,
    requestId: 'q-1',
    ...(delivery ? { delivery } : {}),
    questions: [{ id: 'a', question: SECRET_PROMPT, options: [{ label: SECRET_OPTION }, { label: 'Other' }] }],
  };
}

function makeMinimalDispatcher(log: { info(msg: string): void; warn(msg: string): void }, terminalLedger?: HookRequestLedger) {
  const calls: HookRunRequest[] = [];
  const resolvers: Array<(o: HookRunOutcome) => void> = [];
  const runner: HookSessionRunner = {
    isBusy: () => false,
    inspect: async () => null,
    run: (req) => {
      calls.push(req);
      return new Promise<HookRunOutcome>((resolve) => resolvers.push(resolve));
    },
  };
  const map = new Map<string, string>();
  const bindings: HookBindingStore = {
    get: (c, e) => map.get(`${c}|${e}`) ?? null,
    set: (c, e, s) => void map.set(`${c}|${e}`, s),
    remove: (c, e) => void map.delete(`${c}|${e}`),
  };
  const d = createHookDispatcher({
    getConnection: () => ({
      id: 'conn-1',
      name: 'test',
      url: 'wss://example.invalid',
      enabled: true,
      workspaces: { xdmaker: path.resolve('/repos/xdmaker') },
      createdAt: 0,
    }),
    bindings,
    runner,
    log,
    ...(terminalLedger ? { terminalLedger } : {}),
  });
  return {
    d,
    calls,
    finish: (closed = false) => {
      const r = resolvers.shift();
      r?.(closed
        ? { status: 'error', finalText: '', errorMessage: SESSION_CLOSED_MID_TURN_MESSAGE, durationMs: 1 }
        : { status: 'ok', finalText: 'done', errorMessage: null, durationMs: 1 });
    },
  };
}

describe('Hook question publisher bounded delivery retry', () => {
  it('retries initial send when transiently false and settles only that single card', async () => {
    vi.useFakeTimers();
    const frames: HookMessage[] = [];
    let attempts = 0;
    let settle!: (decision: InteractionDecision) => void;
    const publisher = createHookQuestionPublisher({
      requestId: 'turn-1',
      send: (frame) => {
        if (frame.type === 'interaction.request') {
          attempts += 1;
          if (attempts === 1) return false;
        }
        frames.push(frame);
        return true;
      },
      register: () => () => {},
    });

    const opening = publisher.open(makeHookRequest(), {
      answer: vi.fn(),
      settled: new Promise<InteractionDecision>((r) => { settle = r; }),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(attempts).toBe(2);
    const requests = frames.filter((f): f is Extract<HookMessage, { type: 'interaction.request' }> => f.type === 'interaction.request');
    expect(requests).toHaveLength(1);
    const cardId = requests[0]!.payload.interactionId;

    settle({ kind: 'ask_user_question', answers: { a: SECRET_OPTION } });
    await flushMicrotasks();
    const cancels = frames.filter((f): f is Extract<HookMessage, { type: 'interaction.cancel' }> => f.type === 'interaction.cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.payload.interactionId).toBe(cardId);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries sequential step 2 on transient failure and submits full answer', async () => {
    vi.useFakeTimers();
    const frames: HookMessage[] = [];
    const handlers = new Map<string, (button: string, text?: string) => Promise<boolean>>();
    const answer = vi.fn();
    let step2Attempts = 0;
    const publisher = createHookQuestionPublisher({
      requestId: 'turn-seq',
      sequential: true,
      send: (frame) => {
        if (frame.type === 'interaction.request' && frame.payload.title.includes('2/2')) {
          step2Attempts += 1;
          if (step2Attempts === 1) return false;
        }
        frames.push(frame);
        return true;
      },
      register: (id, handler) => {
        handlers.set(id, handler);
        return () => { handlers.delete(id); };
      },
    });

    await publisher.open(
      {
        kind: 'ask_user_question',
        requestId: 'q-seq',
        questions: [
          { id: 'env', header: 'Env', question: 'Which env?', options: [{ label: 'Test' }] },
          { id: 'lang', header: 'Lang', question: 'Which lang?', options: [{ label: 'ZH' }] },
        ],
      },
      { answer, settled: new Promise(() => {}) },
    );

    const step1 = frames.find((f): f is Extract<HookMessage, { type: 'interaction.request' }> => f.type === 'interaction.request')!;
    await handlers.get(step1.payload.interactionId)!(step1.payload.buttons[0]!.id);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    const step2Cards = frames.filter(
      (f): f is Extract<HookMessage, { type: 'interaction.request' }> =>
        f.type === 'interaction.request' && f.payload.title.includes('2/2'),
    );
    expect(step2Attempts).toBe(2);
    expect(step2Cards).toHaveLength(1);
    await handlers.get(step2Cards[0]!.payload.interactionId)!(step2Cards[0]!.payload.buttons[0]!.id);
    expect(answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { env: 'Test', lang: 'ZH' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs exactly once without question text when retries are exhausted', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    let attempts = 0;
    const publisher = createHookQuestionPublisher({
      requestId: 'turn-exhaust',
      send: () => {
        attempts += 1;
        return false;
      },
      register: () => () => {},
      log: { info: vi.fn(), warn },
    });

    const rejected = expect(
      publisher.open(makeHookRequest(), { answer: vi.fn(), settled: new Promise(() => {}) }),
    ).rejects.toThrow('question connection unavailable');

    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(attempts).toBe(4);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('turn-exhaust');
    expect(logged).not.toContain(SECRET_PROMPT);
    expect(logged).not.toContain(SECRET_OPTION);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['desktop_answered', 'cancelled', 'expired', 'drained', 'signal_aborted'] as const)(
    'stops retrying immediately and clears timer when %s during backoff',
    async (trigger) => {
      vi.useFakeTimers();
      let settle!: (decision: InteractionDecision) => void;
      const ac = new AbortController();
      let attempts = 0;
      const publisher = createHookQuestionPublisher({
        requestId: `turn-${trigger}`,
        send: () => {
          attempts += 1;
          return false;
        },
        register: () => () => {},
        signals: () => [ac.signal],
      });

      const rejected = expect(
        publisher.open(makeHookRequest(), {
          answer: vi.fn(),
          settled: new Promise<InteractionDecision>((r) => { settle = r; }),
        }),
      ).rejects.toThrow('question connection unavailable');

      await flushMicrotasks();
      expect(attempts).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      if (trigger === 'desktop_answered') settle({ kind: 'ask_user_question', answers: { a: SECRET_OPTION } });
      else if (trigger === 'cancelled') settle({ kind: 'ask_user_question', answers: {}, dismissed: true } as InteractionDecision);
      else if (trigger === 'expired') settle({ kind: 'ask_user_question', answers: {} });
      else if (trigger === 'drained') void publisher.drain();
      else ac.abort();

      await flushMicrotasks();
      expect(vi.getTimerCount()).toBe(0);
      await rejected;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(attempts).toBe(1);
    },
  );
});

describe('Telegram msg.op question publisher bounded delivery retry', () => {
  it('retries explicit RATE_LIMITED failure with fresh opId and edits only that single card on settlement', async () => {
    vi.useFakeTimers();
    const router = createMsgOpResultRouter();
    const frames: Extract<HookMessage, { type: 'msg.op' }>[] = [];
    let settle!: (decision: InteractionDecision) => void;
    let sendCount = 0;
    const send = (frame: HookMessage) => {
      if (frame.type !== 'msg.op') return true;
      frames.push(frame);
      queueMicrotask(() => {
        if (frame.payload.action.kind === 'send') {
          sendCount += 1;
          if (sendCount === 1) {
            router.settle({ opId: frame.payload.opId, ok: false, errorCode: 'RATE_LIMITED', retryAfterMs: 1_500 });
          } else {
            router.settle({ opId: frame.payload.opId, ok: true, messageId: '42' });
          }
        } else {
          router.settle({ opId: frame.payload.opId, ok: true, messageId: '42' });
        }
      });
      return true;
    };

    const publisher = createTelegramNoticePublisher({
      connectionId: 'conn-1',
      requestId: 'req-tg-1',
      externalKey: 'telegram:dm:1',
      router,
      getSend: () => send,
      register: () => () => {},
    });

    const opening = publisher.open(makeHookRequest('async'), {
      answer: vi.fn(),
      settled: new Promise<InteractionDecision>((r) => { settle = r; }),
    });

    await vi.advanceTimersByTimeAsync(1_500);
    await opening;
    expect(sendCount).toBe(2);
    expect(frames[0]!.payload.opId).not.toBe(frames[1]!.payload.opId);

    settle({ kind: 'ask_user_question', answers: { a: SECRET_OPTION } });
    await flushMicrotasks();
    const edits = frames.filter((f) => f.payload.action.kind === 'edit');
    expect(edits).toHaveLength(1);
    expect(edits[0]!.payload).toMatchObject({
      interactionClosed: true,
      action: { kind: 'edit', messageId: '42', buttons: [] },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['timeout', 'outcome_unknown'] as const)(
    'does not retry Telegram %s and logs once without question text',
    async (mode) => {
      vi.useFakeTimers();
      const router = createMsgOpResultRouter();
      const warn = vi.fn();
      const frames: Extract<HookMessage, { type: 'msg.op' }>[] = [];
      const send = (frame: HookMessage) => {
        if (frame.type !== 'msg.op') return true;
        frames.push(frame);
        if (mode === 'outcome_unknown') {
          queueMicrotask(() => {
            router.settle({ opId: frame.payload.opId, ok: false, errorCode: 'OUTCOME_UNKNOWN' });
          });
        }
        return true;
      };

      const publisher = createTelegramNoticePublisher({
        connectionId: 'conn-1',
        requestId: `req-${mode}`,
        externalKey: 'telegram:dm:1',
        router,
        getSend: () => send,
        register: () => () => {},
        log: { warn },
      });

      const rejected = expect(
        publisher.open(makeHookRequest('async'), { answer: vi.fn(), settled: new Promise(() => {}) }),
      ).rejects.toThrow('question delivery not confirmed');

      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(frames).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0] ?? '');
      expect(logged).toContain(`req-${mode}`);
      expect(logged).not.toContain(SECRET_PROMPT);
      expect(logged).not.toContain(SECRET_OPTION);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('logs exactly once without question text when Telegram retries are exhausted', async () => {
    vi.useFakeTimers();
    const router = createMsgOpResultRouter();
    const warn = vi.fn();
    let attempts = 0;
    const send = (frame: HookMessage) => {
      if (frame.type !== 'msg.op') return true;
      attempts += 1;
      queueMicrotask(() => {
        router.settle({ opId: frame.payload.opId, ok: false, errorCode: 'RATE_LIMITED', retryAfterMs: 500 });
      });
      return true;
    };

    const publisher = createTelegramNoticePublisher({
      connectionId: 'conn-1',
      requestId: 'req-tg-exhaust',
      externalKey: 'telegram:dm:1',
      router,
      getSend: () => send,
      register: () => () => {},
      log: { warn },
    });

    const rejected = expect(
      publisher.open(makeHookRequest('async'), { answer: vi.fn(), settled: new Promise(() => {}) }),
    ).rejects.toThrow('question delivery not confirmed');

    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(attempts).toBe(4);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('req-tg-exhaust');
    expect(logged).not.toContain(SECRET_PROMPT);
    expect(logged).not.toContain(SECRET_OPTION);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['desktop_answered', 'cancelled', 'expired', 'account_switch', 'connection_replaced'] as const)(
    'stops Telegram retries immediately and clears timer when %s during backoff',
    async (trigger) => {
      vi.useFakeTimers();
      const router = createMsgOpResultRouter();
      let settle!: (decision: InteractionDecision) => void;
      const ac = new AbortController();
      let attempts = 0;
      const send1 = (frame: HookMessage) => {
        if (frame.type !== 'msg.op') return true;
        attempts += 1;
        queueMicrotask(() => {
          router.settle({ opId: frame.payload.opId, ok: false, errorCode: 'RATE_LIMITED', retryAfterMs: 5_000 });
        });
        return true;
      };
      let currentSend: ((frame: HookMessage) => boolean) | undefined = send1;

      const publisher = createTelegramNoticePublisher({
        connectionId: 'conn-1',
        requestId: `req-tg-${trigger}`,
        externalKey: 'telegram:dm:1',
        router,
        getSend: () => currentSend,
        register: () => () => {},
        signals: () => [ac.signal],
      });

      const rejected = expect(
        publisher.open(makeHookRequest('async'), {
          answer: vi.fn(),
          settled: new Promise<InteractionDecision>((r) => { settle = r; }),
        }),
      ).rejects.toThrow('question delivery not confirmed');

      await flushMicrotasks();
      expect(attempts).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      if (trigger === 'desktop_answered') settle({ kind: 'ask_user_question', answers: { a: SECRET_OPTION } });
      else if (trigger === 'cancelled') settle({ kind: 'ask_user_question', answers: {}, dismissed: true } as InteractionDecision);
      else if (trigger === 'expired') settle({ kind: 'ask_user_question', answers: {} });
      else if (trigger === 'account_switch') {
        currentSend = undefined;
        ac.abort();
      } else {
        currentSend = () => true;
        ac.abort();
      }

      await flushMicrotasks();
      expect(vi.getTimerCount()).toBe(0);
      await rejected;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(attempts).toBe(1);
    },
  );
});

describe('Direct IM question presentation failure handling', () => {
  it('plain-text channel does not retry, logs once, and emits no stray expired text on settlement', async () => {
    let settle!: (decision: InteractionDecision) => void;
    const sendText = vi
      .fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValue({ messageId: 'm-stray' });
    const warn = vi.fn();
    const im = { name: 'wechat', sendText } as unknown as TextChannelIM;

    await expect(
      presentImQuestion({
        output: { kind: 'chunked-text', im } as ImOutputDriver,
        lane: 'user-1',
        respondent: 'user-1',
        request: makeHookRequest(),
        controls: { answer: vi.fn(), settled: new Promise<InteractionDecision>((r) => { settle = r; }) },
        current: () => true,
        warn,
      }),
    ).rejects.toThrow('network error');

    settle({ kind: 'ask_user_question', answers: {} });
    await flushMicrotasks();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rich-card direct channel does not retry, logs once, and does not update on settlement', async () => {
    let settle!: (decision: InteractionDecision) => void;
    const sendInteractiveCard = vi.fn().mockRejectedValueOnce(new Error('feishu timeout'));
    const updateInteractiveCard = vi.fn();
    const warn = vi.fn();
    const im = {
      name: 'feishu',
      sendInteractiveCard,
      updateInteractiveCard,
      onCardAction: () => () => {},
    } as unknown as TextChannelIM;

    await expect(
      presentImQuestion({
        output: { kind: 'rich-card', im } as ImOutputDriver,
        lane: 'group-1',
        respondent: 'alice',
        request: makeHookRequest(),
        controls: { answer: vi.fn(), settled: new Promise<InteractionDecision>((r) => { settle = r; }) },
        current: () => true,
        warn,
      }),
    ).rejects.toThrow('feishu timeout');

    settle({ kind: 'ask_user_question', answers: {} });
    await flushMicrotasks();
    expect(sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(updateInteractiveCard).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('Dispatcher account switch and connection replacement abort retry timers immediately', () => {
  it.each(['account_switch'] as const)(
    'Hook publisher stops retrying immediately on dispatcher %s',
    async (mode) => {
      vi.useFakeTimers();
      const log = { info: vi.fn(), warn: vi.fn() };
      const { d, calls, finish } = makeMinimalDispatcher(log);
      let questionAttempts = 0;
      const send1 = (m: HookMessage) => {
        if (m.type === 'interaction.request') {
          questionAttempts += 1;
          return false;
        }
        return true;
      };
      const send2 = vi.fn((_m: HookMessage) => true);

      d.onConnected('conn-1', send1, [HOOK_FEATURE_IM_QUESTIONS]);
      d.handleDispatch('conn-1', {
        requestId: 'req-disp-1',
        externalKey: 'slack:C1:1.1',
        workspace: 'xdmaker',
        sessionId: null,
        prompt: 'go',
        source: { im: 'slack' },
      }, send1);
      await flushMicrotasks(20);

      const opening = calls[0]!.onQuestion!(makeHookRequest(), {
        answer: vi.fn(),
        settled: new Promise(() => {}),
      });
      const rejected = expect(opening).rejects.toThrow('question connection unavailable');
      await flushMicrotasks();
      expect(questionAttempts).toBe(1);
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);

      const deactivating = d.deactivateAccount();
      await flushMicrotasks();
      expect(vi.getTimerCount()).toBe(0);
      await rejected;
      finish();
      await deactivating;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(questionAttempts).toBe(1);
      expect(send2.mock.calls.filter(([m]) => m.type === 'interaction.request')).toHaveLength(0);
      d.dispose();
    },
  );

  it('Telegram publisher stops retrying immediately on dispatcher connection replacement', async () => {
    vi.useFakeTimers();
    const log = { info: vi.fn(), warn: vi.fn() };
    const { d, calls, finish } = makeMinimalDispatcher(log);
    let opAttempts = 0;
    const send1 = (m: HookMessage) => {
      if (m.type === 'msg.op' && m.payload.purpose === 'turn-notice') {
        opAttempts += 1;
        queueMicrotask(() => {
          d.onMessageOpResult({
            opId: m.payload.opId,
            ok: false,
            errorCode: 'RATE_LIMITED',
            retryAfterMs: 5_000,
          });
        });
      }
      return true;
    };
    const send2 = vi.fn((_m: HookMessage) => true);

    d.onConnected('conn-1', send1, [HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_QUESTION_OPS]);
    d.handleDispatch('conn-1', {
      requestId: 'req-disp-tg',
      externalKey: 'telegram:dm:1:2:g1',
      workspace: 'xdmaker',
      sessionId: null,
      prompt: 'go',
      source: { im: 'telegram' },
    }, send1);
    await flushMicrotasks(20);

    const opening = calls[0]!.onQuestion!(makeHookRequest('async'), {
      answer: vi.fn(),
      settled: new Promise(() => {}),
    });
    const rejected = expect(opening).rejects.toThrow('question delivery not confirmed');
    await flushMicrotasks();
    expect(opAttempts).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);

    d.onConnected('conn-1', send2, [HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_QUESTION_OPS]);
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(0);
    await rejected;
    finish();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(opAttempts).toBe(1);
    d.dispose();
  });
});

async function startWired(im: 'slack' | 'feishu' | 'telegram', terminalLedger?: HookRequestLedger) {
  vi.useFakeTimers();
  const log = { info: vi.fn(), warn: vi.fn() };
  const h = makeMinimalDispatcher(log, terminalLedger);
  const wire = { notice: (_frame: HookMessage) => true, open: true, failNext: false, sent: [] as HookMessage[], reply: undefined as undefined | ((m: HookMessage) => void) };
  const transportSend = (m: HookMessage): boolean => {
    if (!wire.open || !wire.notice(m)) return false;
    if (wire.failNext && m.type === 'interaction.request') { wire.failNext = false; return false; }
    wire.sent.push(m);
    wire.reply?.(m);
    return true;
  };
  const connect = (d = h.d) => d.onConnected('conn-1', (m) => transportSend(m),
    [HOOK_FEATURE_IM_QUESTIONS, HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_QUESTION_OPS]);
  const dispatch = (requestId: string, externalKey: string) => h.d.handleDispatch('conn-1', {
    requestId, externalKey, workspace: 'xdmaker', sessionId: null, prompt: 'go', source: { im },
  }, transportSend);
  connect();
  dispatch('req-wired', im === 'telegram' ? 'telegram:dm:1:2:g1' : `${im}:C1:1.1`);
  await flushMicrotasks(20);
  const ask = () => void h.calls[0]!.onQuestion!(makeHookRequest('async'), {
    answer: vi.fn(), settled: new Promise(() => {}),
  })?.catch(() => undefined);
  const cards = () => wire.sent.filter((m) => m.type === 'interaction.request').length;
  return { ...h, log, wire, connect, dispatch, ask, cards };
}

describe('Question card delivery with the production send wiring', () => {
  describe.each(['slack', 'telegram'] as const)('%s async first delivery during turn cleanup', im => {
    it.each(['retry', 'answered', 'logout', 'dispose', 'cancelled', 'exhausted'] as const)('%s', async mode => {
      const p = await startWired(im);
      const settled = Promise.withResolvers<InteractionDecision>();
      const answer = vi.fn();
      const attempts: string[] = [];
      p.wire.notice = frame => {
        if (frame.type === 'interaction.request') {
          attempts.push(frame.payload.interactionId);
          return mode !== 'exhausted' && attempts.length > 1;
        }
        if (frame.type !== 'msg.op' || frame.payload.purpose !== 'turn-notice') return true;
        const { opId, interactionId, action } = frame.payload;
        if (action.kind === 'send') attempts.push(interactionId!);
        const limited = action.kind === 'send' && (attempts.length === 1 || mode === 'exhausted');
        queueMicrotask(() => p.d.onMessageOpResult(limited
          ? { opId, ok: false, errorCode: 'RATE_LIMITED', retryAfterMs: mode === 'exhausted' ? 15_000 : 1_500 }
          : { opId, ok: true, messageId: '42' }));
        return true;
      };
      const delivered = p.calls[0]!.onQuestion!(makeHookRequest('async'), { answer, settled: settled.promise })
        .then(() => true, () => false);
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toHaveLength(1);
      p.finish(mode === 'cancelled');
      await vi.advanceTimersByTimeAsync(100);
      if (mode === 'cancelled') {
        expect(p.wire.sent.find(f => f.type === 'turn.end')?.payload).toMatchObject({ status: 'cancelled' });
      }
      if (mode === 'answered') settled.resolve({ kind: 'ask_user_question', answers: { a: 'Other' } });
      if (mode === 'logout') await p.d.deactivateAccount();
      if (mode === 'dispose') p.d.dispose();
      await vi.advanceTimersByTimeAsync(14_000);
      if (mode === 'retry' || mode === 'exhausted') {
        expect(p.wire.sent.filter(f => f.type === 'turn.end')).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await delivered).toBe(mode === 'retry');
      expect(attempts).toHaveLength(mode === 'retry' ? 2 : mode === 'exhausted' ? 4 : 1);
      expect(new Set(attempts).size).toBe(1);
      if (mode === 'retry') {
        p.d.handleInteractionDecision('conn-1', {
          requestId: 'req-wired', interactionId: attempts[0]!, buttonId: 'question:reply', answerText: '1',
        });
        await flushMicrotasks();
        expect(answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { a: SECRET_OPTION } });
        settled.resolve(answer.mock.calls[0]![0]);
        await flushMicrotasks();
      }
      if (mode !== 'dispose') p.d.dispose();
    });
  });

  it('delivers an unsent Hook card exactly once after the connection comes back', async () => {
    const p = await startWired('slack');
    p.wire.open = false;
    p.ask();
    await flushMicrotasks();
    p.d.onDisconnected('conn-1');
    await vi.advanceTimersByTimeAsync(500);
    p.wire.open = true;
    p.connect();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.cards()).toBe(1);
    p.d.dispose();
  });

  it('keeps retrying a Hook card when an unrelated task is dispatched meanwhile', async () => {
    const p = await startWired('slack');
    p.connect();
    p.wire.failNext = true;
    p.ask();
    await flushMicrotasks();
    p.dispatch('req-other', 'slack:C2:2.2');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.cards()).toBe(1);
    p.d.dispose();
  });

  it('does not resend a Telegram card when the server rejection does not prove it was not sent', async () => {
    const p = await startWired('telegram');
    let sends = 0;
    p.wire.reply = (m) => {
      if (m.type !== 'msg.op' || m.payload.purpose !== 'turn-notice') return;
      sends += 1;
      const opId = m.payload.opId;
      queueMicrotask(() => p.d.onMessageOpResult({ opId, ok: false, errorCode: 'PERSIST_FAILED' }));
    };
    p.ask();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sends).toBe(1);
    p.d.dispose();
  });
});

describe.each(['slack', 'feishu'] as const)('%s async questions still held when the turn ends', im => {
  async function startOffline() {
    const p = await startWired(im);
    const timers = vi.getTimerCount();
    const offline = (retired = false) => { p.wire.open = false; p.d.onDisconnected('conn-1', retired); };
    const online = () => { p.wire.open = true; p.connect(); };
    const hold = (requestId: string) => {
      const settled = Promise.withResolvers<InteractionDecision>();
      const answer = vi.fn();
      const request = makeHookRequest('async');
      void p.calls[0]!.onQuestion!({ ...request, requestId, questions: [{ ...request.questions[0]!, question: requestId }] },
        { answer, settled: settled.promise })?.catch(() => undefined);
      return { answer, settled };
    };
    const shown = () => p.wire.sent.flatMap(m => (m.type === 'interaction.request' ? [m.payload] : []));
    const ended = () => p.wire.sent.filter(m => m.type === 'turn.end').length;
    offline();
    return { ...p, timers, offline, online, hold, shown, ended };
  }

  it('sends the card once after a short outage and accepts the answer', async () => {
    const p = await startOffline();
    const { answer, settled } = p.hold('q-1');
    await flushMicrotasks();
    p.finish();
    await vi.advanceTimersByTimeAsync(500);
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.shown()).toHaveLength(1);
    expect(p.ended()).toBe(1);
    p.d.handleInteractionDecision('conn-1', {
      requestId: 'req-wired', interactionId: p.shown()[0]!.interactionId, buttonId: 'question:reply', answerText: '1',
    });
    await flushMicrotasks();
    expect(answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { a: SECRET_OPTION } });
    settled.resolve(answer.mock.calls[0]![0]);
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(p.timers);
    p.d.dispose();
  });

  it.each(['long before', 'just before', 0, 1, 2, 3, 4, 20] as const)(
    'keeps every held question in order without duplicates when reconnecting around the turn end (%s)', async order => {
      const p = await startOffline();
      const ids = ['q-1', 'q-2', 'q-3'];
      ids.forEach(p.hold);
      await flushMicrotasks();
      if (typeof order === 'number') {
        p.finish();
        await flushMicrotasks(order);
      }
      p.online();
      if (order === 'long before') await vi.advanceTimersByTimeAsync(20_000);
      if (typeof order !== 'number') p.finish();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(p.shown().map(card => ids.find(id => card.body.includes(id)))).toEqual(ids);
      expect(p.ended()).toBe(1);
      p.offline();
      p.online();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(p.shown()).toHaveLength(3);
      p.d.dispose();
    });

  it.each([
    'stopped', 'answered', 'expired', 'connection closed', 'account switched',
    'stopped during cleanup', 'answered during cleanup', 'connection closed during cleanup', 'account switched during cleanup',
  ] as const)('drops the held question once it is %s', async mode => {
    const p = await startOffline();
    const { settled } = p.hold('q-1');
    await flushMicrotasks();
    let deactivating: Promise<void> | undefined;
    const during = mode.endsWith('during cleanup');
    if (during) {
      p.finish();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.getTimerCount()).toBeGreaterThan(p.timers);
    }
    if (mode === 'stopped during cleanup') p.online();
    if (mode.startsWith('stopped')) p.d.cancel('conn-1', 'req-wired');
    if (mode.startsWith('answered')) settled.resolve({ kind: 'ask_user_question', answers: { a: 'Other' } });
    if (mode === 'expired') settled.reject(new Error('expired'));
    if (mode.startsWith('connection closed')) p.offline(true);
    if (mode.startsWith('account switched')) deactivating = p.d.deactivateAccount();
    await flushMicrotasks();
    if (!during) p.finish();
    await vi.advanceTimersByTimeAsync(100);
    await deactivating;
    if (deactivating) p.d.activateAccount();
    expect(vi.getTimerCount()).toBe(p.timers);
    if (mode !== 'stopped during cleanup') p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.shown()).toHaveLength(0);
    p.d.dispose();
  });

  it('gives up after the last retry and logs one warning without the question text', async () => {
    const p = await startOffline();
    p.hold(SECRET_PROMPT);
    await flushMicrotasks();
    p.finish();
    await vi.advanceTimersByTimeAsync(13_500);
    expect(p.log.warn.mock.calls.filter(([m]) => m.includes('could not be shown'))).toHaveLength(1);
    expect(JSON.stringify(p.log.warn.mock.calls)).not.toContain(SECRET_PROMPT);
    expect(vi.getTimerCount()).toBe(p.timers);
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.shown()).toHaveLength(0);
    expect(p.ended()).toBe(1);
    p.d.dispose();
  });

  it('does not send a held approval card after the turn ends', async () => {
    const p = await startOffline();
    p.calls[0]!.onInteraction!({ interactionId: 'approval', kind: 'permission', title: 'Run?', body: 'ls', buttons: [] });
    p.hold('q-1');
    await flushMicrotasks();
    p.finish();
    await vi.advanceTimersByTimeAsync(500);
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.shown().map(card => card.kind)).toEqual(['ask_user_question']);
    p.d.dispose();
  });
});

describe.each(['slack', 'feishu', 'telegram'] as const)('%s final reply while question delivery is still finishing', im => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  async function startCleanup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-final-'));
    dirs.push(dir);
    const openLedger = () => createHookRequestLedger({ filePath: path.join(dir, 'ledger.json'), log: { warn: vi.fn() } });
    const p = await startWired(im, openLedger());
    const offline = (d = p.d) => { p.wire.open = false; d.onDisconnected('conn-1'); };
    const online = (d = p.d) => { p.wire.open = true; p.connect(d); };
    const isQuestion = (m: HookMessage) => m.type === 'interaction.request' || (m.type === 'msg.op' && m.payload.purpose === 'turn-notice');
    const delivered = () => p.wire.sent.flatMap(m => (m.type === 'turn.end' ? ['reply'] : isQuestion(m) ? ['question'] : []));
    let failures = 1;
    p.wire.reply = m => {
      if (m.type !== 'msg.op') return;
      const { opId } = m.payload;
      const limited = isQuestion(m) && failures-- > 0;
      queueMicrotask(() => p.d.onMessageOpResult(limited
        ? { opId, ok: false, errorCode: 'RATE_LIMITED', retryAfterMs: 5_000 } : { opId, ok: true, messageId: '42' }));
    };
    if (im !== 'telegram') offline();
    p.ask();
    await vi.advanceTimersByTimeAsync(100);
    p.finish();
    await vi.advanceTimersByTimeAsync(500);
    expect(delivered()).not.toContain('reply');
    p.wire.sent.length = 0;
    return { ...p, openLedger, offline, online, delivered };
  }

  it('sends the reply once after switching accounts and back', async () => {
    const p = await startCleanup();
    await p.d.deactivateAccount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.delivered()).toEqual([]);
    p.d.activateAccount();
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    p.offline();
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.delivered()).toEqual(['reply']);
    expect(p.openLedger().listPending('conn-1')).toEqual([]);
    p.d.dispose();
  });

  it('sends the reply once after the app restarts', async () => {
    const p = await startCleanup();
    vi.clearAllTimers();
    const next = makeMinimalDispatcher(p.log, p.openLedger());
    p.online(next.d);
    await vi.advanceTimersByTimeAsync(20_000);
    p.offline(next.d);
    p.online(next.d);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.delivered()).toEqual(['reply']);
    next.d.dispose();
  });

  it('keeps the question ahead of the reply and sends both once when reconnecting', async () => {
    const p = await startCleanup();
    p.offline();
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    p.offline();
    p.online();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.delivered()).toEqual(im === 'telegram' ? ['reply'] : ['question', 'reply']);
    expect(p.openLedger().listPending('conn-1')).toEqual([]);
    p.d.dispose();
  });
});
