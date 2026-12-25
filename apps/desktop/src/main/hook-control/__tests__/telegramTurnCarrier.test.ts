import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MESSAGE_OP_ERROR_OUTCOME_UNKNOWN,
  MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE,
  MESSAGE_OP_ERROR_RATE_LIMITED,
  type HookMessage,
  type HookMessageOpMessage,
  type MessageOpResultPayload,
} from '@cindy/slack-hook-protocol';

import { createMsgOpResultRouter, isTelegramTurnOpId } from '../telegramMsgOp';
import {
  createOfficialTelegramTurnCarrier,
  isClientFinalEligible,
  TELEGRAM_DM_COMPLETION_EFFECT_ID,
} from '../telegramTurnCarrier';

const THROTTLE_MS = 1500;
const log = { info: vi.fn(), warn: vi.fn() };

function harness(
  opts: {
    requestId?: string;
    resultTimeoutMs?: number;
    directMessage?: boolean;
    ownerName?: string | null;
    locale?: string;
  } = {},
) {
  const router = createMsgOpResultRouter();
  const sent: HookMessageOpMessage[] = [];
  let online = true;
  const send = (m: HookMessage): boolean => {
    if (!online) return false;
    sent.push(m as HookMessageOpMessage);
    return true;
  };
  const carrier = createOfficialTelegramTurnCarrier({
    connectionId: 'conn-1',
    requestId: opts.requestId ?? 'req-1',
    externalKey: 'telegram:group:bot:-100:u:g1',
    directMessage: opts.directMessage ?? false,
    ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
    ...(opts.locale !== undefined ? { locale: opts.locale } : {}),
    getSend: () => (online ? send : undefined),
    router,
    log,
    ...(opts.resultTimeoutMs !== undefined ? { resultTimeoutMs: opts.resultTimeoutMs } : {}),
  });
  const last = (): HookMessageOpMessage => sent[sent.length - 1]!;
  const reply = (result: Partial<MessageOpResultPayload> & { ok: boolean }): void => {
    router.settle({ opId: last().payload.opId, ...result });
  };
  return {
    router,
    carrier,
    sent,
    last,
    reply,
    setOnline: (v: boolean) => {
      online = v;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await flushMicrotasks();
}

beforeEach(() => {
  vi.useFakeTimers();
  log.info.mockClear();
  log.warn.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('官方 Telegram 进度载体(msg.op)', () => {
  it('首帧 send(HTML, purpose=turn-progress), 后续 edit 同一条消息', async () => {
    const h = harness();
    h.carrier.update('**工作中**');
    expect(h.sent).toHaveLength(0);
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.last().payload).toMatchObject({
      requestId: 'req-1',
      purpose: 'turn-progress',
      scope: { externalKey: 'telegram:group:bot:-100:u:g1' },
      action: { kind: 'send', tier: 'html', text: '<b>工作中</b>' },
    });
    expect(isTelegramTurnOpId(h.last().payload.opId)).toBe(true);
    h.reply({ ok: true, messageId: '901' });
    await flushMicrotasks();

    h.carrier.update('**工作中**\n\n第二步');
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(2);
    expect(h.last().payload.action).toMatchObject({ kind: 'edit', messageId: '901', tier: 'html' });
    h.reply({ ok: true });
    await flushMicrotasks();
  });

  it('HTML 被拒(channelErrorCode=400) → 同一帧以 plain 原 markdown 重发, 换新 opId', async () => {
    const h = harness();
    h.carrier.update('坏 <标签');
    await advance(THROTTLE_MS);
    const htmlOp = h.last().payload;
    h.reply({ ok: false, channelErrorCode: 400, error: "Bad Request: can't parse entities" });
    await flushMicrotasks();
    expect(h.sent).toHaveLength(2);
    const plainOp = h.last().payload;
    expect(plainOp.action).toMatchObject({ kind: 'send', tier: 'plain', text: '坏 <标签' });
    expect(plainOp.opId).not.toBe(htmlOp.opId);
    h.reply({ ok: true, messageId: '7' });
    await flushMicrotasks();

    h.carrier.update('**粗体** 后续');
    await advance(THROTTLE_MS);
    h.reply({ ok: false, channelErrorCode: 400, error: "Bad Request: can't parse entities" });
    await flushMicrotasks();
    expect(h.last().payload.action).toMatchObject({
      kind: 'edit',
      messageId: '7',
      tier: 'plain',
      text: '粗体 后续',
    });
  });

  it('message is not modified 视为成功: 不回落、不重试', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.reply({ ok: true, messageId: '1' });
    await flushMicrotasks();
    h.carrier.update('B');
    await advance(THROTTLE_MS);
    h.reply({
      ok: false,
      channelErrorCode: 400,
      error: 'Bad Request: message is not modified: specified new message content is the same',
    });
    await flushMicrotasks();
    expect(h.sent).toHaveLength(2);
    await advance(THROTTLE_MS * 3);
    expect(h.sent).toHaveLength(2);
  });

  it('429 按 retryAfterMs 退避, 期间的新帧合并, 窗口后只发最新一帧', async () => {
    const h = harness();
    h.carrier.update('第 1 帧');
    await advance(THROTTLE_MS);
    h.reply({ ok: true, messageId: '1' });
    await flushMicrotasks();

    h.carrier.update('第 2 帧');
    await advance(THROTTLE_MS);
    const limited = h.last().payload;
    h.reply({ ok: false, channelErrorCode: 429, retryAfterMs: 10_000, error: 'Too Many Requests' });
    await flushMicrotasks();
    h.carrier.update('第 3 帧');
    await advance(THROTTLE_MS);
    h.carrier.update('第 4 帧');
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(2);

    await advance(10_000);
    expect(h.sent).toHaveLength(3);
    expect(h.last().payload.opId).not.toBe(limited.opId);
    h.reply({ ok: true });
    await flushMicrotasks();
    await advance(THROTTLE_MS);
    const texts = h.sent.map((m) => (m.payload.action as { text?: string }).text);
    expect(texts[texts.length - 1]).toBe('第 4 帧');
    expect(texts).not.toContain('第 3 帧');
  });

  it('25s 429 退避期间 15 次连续进度更新绝不齐射重复 edit，仅在退避完成后尾沿补发 1 次最新帧', async () => {
    const h = harness();
    h.carrier.update('第 0 帧');
    await advance(THROTTLE_MS);
    h.reply({ ok: true, messageId: '1' });
    await flushMicrotasks();

    h.carrier.update('第 1 帧');
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(2);
    h.reply({ ok: false, channelErrorCode: 429, retryAfterMs: 25_000, error: 'Too Many Requests' });
    await flushMicrotasks();

    for (let i = 2; i <= 16; i += 1) {
      h.carrier.update(`第 ${i} 帧`);
      await advance(THROTTLE_MS);
    }
    expect(h.sent).toHaveLength(2);

    await advance(2_500);
    expect(h.sent).toHaveLength(3);
    expect(h.last().payload.action).toMatchObject({ kind: 'edit', messageId: '1', text: '第 16 帧' });
    h.reply({ ok: true });
    await flushMicrotasks();

    await advance(THROTTLE_MS * 10);
    expect(h.sent).toHaveLength(3);
  });

  it('回执未知(超时)时首帧 send 原样重发(同 opId 同正文), 对账成功后补 edit 到最新帧', async () => {
    const h = harness({ resultTimeoutMs: 5_000 });
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    const first = h.last().payload;
    await advance(5_000);
    h.carrier.update('A 继续');
    await advance(THROTTLE_MS);
    expect(h.last().payload).toEqual(first);
    h.reply({ ok: true, messageId: '42' });
    await flushMicrotasks();
    expect(h.last().payload.action).toMatchObject({
      kind: 'edit',
      messageId: '42',
      text: 'A 继续',
    });
  });

  it('OUTCOME_UNKNOWN 与超时同处理: 不换 opId', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    const first = h.last().payload;
    h.reply({ ok: false, errorCode: MESSAGE_OP_ERROR_OUTCOME_UNKNOWN });
    await flushMicrotasks();
    h.carrier.update('B');
    await advance(THROTTLE_MS);
    expect(h.last().payload).toEqual(first);
  });

  it('服务端限速拒收(RATE_LIMITED + retryAfterMs)按 429 退避', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.reply({ ok: false, errorCode: MESSAGE_OP_ERROR_RATE_LIMITED, retryAfterMs: 4_000 });
    await flushMicrotasks();
    await advance(3_000);
    expect(h.sent).toHaveLength(1);
    await advance(1_000);
    expect(h.sent).toHaveLength(2);
    expect(h.last().payload.opId).toBe('req-1:progress:send:1');
  });

  it('发不出去(离线)不占在途槽, 恢复后以原 send opId 重试', async () => {
    const h = harness();
    h.setOnline(false);
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(0);
    h.setOnline(true);
    h.carrier.update('A 继续');
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.last().payload.opId).toBe('req-1:progress:send:0');
  });

  it('明确失败后 send 换号, 不拿回同一份失败', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.reply({ ok: false, error: 'boom' });
    await flushMicrotasks();
    h.carrier.update('B');
    await advance(THROTTLE_MS);
    expect(h.last().payload.opId).toBe('req-1:progress:send:1');
  });

  it('服务端回 PROGRESS_UNAVAILABLE(私聊草稿 / 已收口) → 本轮不再发任何进度 op', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.reply({ ok: false, errorCode: MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE });
    await flushMicrotasks();
    h.carrier.update('B');
    await advance(THROTTLE_MS * 3);
    expect(h.sent).toHaveLength(1);
  });

  it('NO_REPLY 哨兵(及其流式前缀)不落地 —— 与个人 driver 同一判据', async () => {
    const h = harness();
    h.carrier.update('NO_');
    await advance(THROTTLE_MS);
    h.carrier.update('NO_REPLY');
    await advance(THROTTLE_MS);
    expect(h.sent).toHaveLength(0);
  });

  it('finish: 管道空闲时同步交出最新帧(先于随后的 turn.end), 之后永不出站', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.reply({ ok: true, messageId: '1' });
    await flushMicrotasks();
    h.carrier.update('最后一帧');
    h.carrier.finish();
    expect(h.sent).toHaveLength(2);
    expect(h.last().payload.action).toMatchObject({ kind: 'edit', text: '最后一帧' });
    h.carrier.update('迟到');
    await advance(THROTTLE_MS * 3);
    expect(h.sent).toHaveLength(2);
  });

  it('close 不冲刷; 关闭后迟到的 400 也不再回落', async () => {
    const h = harness();
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.carrier.close();
    h.reply({ ok: false, channelErrorCode: 400, error: "can't parse entities" });
    await flushMicrotasks();
    expect(h.sent).toHaveLength(1);
  });

  it('不同轮次的 opId 互不相同(按 requestId 派生), 回执不串轮', async () => {
    const a = harness({ requestId: 'req-a' });
    const b = harness({ requestId: 'req-b' });
    a.carrier.update('A');
    b.carrier.update('B');
    await advance(THROTTLE_MS);
    expect(a.last().payload.opId).not.toBe(b.last().payload.opId);
    expect(a.router.settle({ opId: b.last().payload.opId, ok: true, messageId: '2' })).toBe(false);
  });
});

describe('createMsgOpResultRouter', () => {
  it('发送失败 / 断线 / 超时都以 null 收口, 不悬挂', async () => {
    const router = createMsgOpResultRouter();
    const msg = {} as HookMessage;
    await expect(router.request('c', () => false, msg, 'op-a')).resolves.toBeNull();

    const pending = router.request('c', () => true, msg, 'op-b');
    router.failConnection('c');
    await expect(pending).resolves.toBeNull();

    const timed = router.request('c', () => true, msg, 'op-c', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(timed).resolves.toBeNull();

    const ok = router.request('c', () => true, msg, 'op-d');
    expect(router.settle({ opId: 'op-d', ok: true })).toBe(true);
    await expect(ok).resolves.toEqual({ opId: 'op-d', ok: true });
    expect(router.settle({ opId: 'op-d', ok: true })).toBe(false);
  });
});

function autoHarness(
  responder: (payload: HookMessageOpMessage['payload']) => Partial<MessageOpResultPayload> | null,
  opts: {
    directMessage?: boolean;
    resultTimeoutMs?: number;
    ownerName?: string | null;
    locale?: string;
  } = {},
) {
  const router = createMsgOpResultRouter();
  const sent: HookMessageOpMessage[] = [];
  const carrier = createOfficialTelegramTurnCarrier({
    connectionId: 'conn-1',
    requestId: 'req-1',
    externalKey: opts.directMessage ? 'telegram:dm:bot:42' : 'telegram:group:bot:-100:42:g1',
    directMessage: opts.directMessage ?? false,
    ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
    ...(opts.locale !== undefined ? { locale: opts.locale } : {}),
    getSend: () => (m: HookMessage) => {
      const op = m as HookMessageOpMessage;
      sent.push(op);
      const result = responder(op.payload);
      if (result)
        queueMicrotask(() => router.settle({ opId: op.payload.opId, ok: true, ...result }));
      return true;
    },
    router,
    log,
    resultTimeoutMs: opts.resultTimeoutMs ?? 1_000,
  });
  return { carrier, sent };
}

let nextId = 100;
const okWithId = () => ({ ok: true, messageId: String(nextId++) });

describe('官方 Telegram 终稿由客户端发布(turn-final)', () => {
  it.each(['turn-progress', 'turn-final'] as const)(
    '%s 的退避越过交接期限 → 立即交回服务端；交接后不再重发旧 op',
    async (limitedPurpose) => {
      const h = autoHarness((p) =>
        p.purpose === limitedPurpose
          ? { ok: false, errorCode: MESSAGE_OP_ERROR_RATE_LIMITED, retryAfterMs: 937_000 }
          : okWithId(),
      );
      h.carrier.update('工作中');
      await advance(THROTTLE_MS);
      const completed = vi.fn();
      const done = h.carrier.publishFinal({ status: 'ok', finalText: '完整答案' }).then(completed);
      await advance(0);
      expect(completed).toHaveBeenCalledWith(false);
      await done;
      expect(h.sent.filter((m) => m.payload.purpose === 'turn-final')).toHaveLength(
        limitedPurpose === 'turn-final' ? 1 : 0,
      );
      const count = h.sent.length;
      h.carrier.update('迟到进度');
      await advance(3_600_000);
      expect(h.sent).toHaveLength(count);
    },
  );

  it('终稿退避在交接期限内 → 本端等完后重试并完整确认', async () => {
    let limited = true;
    const h = autoHarness((p) => {
      if (p.purpose !== 'turn-final' || !limited) return okWithId();
      limited = false;
      return { ok: false, errorCode: MESSAGE_OP_ERROR_RATE_LIMITED, retryAfterMs: 10_000 };
    });
    const completed = vi.fn();
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '完整答案' }).then(completed);
    await advance(9_000);
    expect(completed).not.toHaveBeenCalled();
    await advance(1_000);
    expect(completed).toHaveBeenCalledWith(true);
    await done;
    expect(h.sent.filter((m) => m.payload.purpose === 'turn-final')).toHaveLength(2);
  });

  it('终稿交接期限先于回执到达：迟到的拒绝不能再触发 HTML 回落', async () => {
    const h = harness({ resultTimeoutMs: 300_000 });
    const completed = vi.fn();
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '完整答案' }).then(completed);
    await advance(120_000);
    expect(completed).toHaveBeenCalledWith(false);
    await done;
    h.reply({ ok: false, channelErrorCode: 400 });
    await advance(300_000);
    expect(h.sent).toHaveLength(1);
  });

  it('有过程载体: Rich 新发终稿首段(私聊挂完成特效), 落地后删掉过程消息, 完整确认', async () => {
    const h = autoHarness(() => okWithId(), { directMessage: true });
    h.carrier.update('**工作中**');
    await advance(THROTTLE_MS);
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '**答案**' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    const kinds = h.sent.map((m) => [
      m.payload.purpose,
      m.payload.action.kind,
      m.payload.finalPart,
    ]);
    expect(kinds).toEqual([
      ['turn-progress', 'send', undefined],
      ['turn-final', 'send', 0],
      ['turn-progress', 'delete', undefined],
    ]);
    expect(h.sent[1].payload.action).toMatchObject({
      tier: 'rich',
      text: '**答案**',
      effectId: TELEGRAM_DM_COMPLETION_EFFECT_ID,
    });
  });

  it('Rich 被拒(400) → 同一段 HTML 新发(换 opId); 群里不挂特效', async () => {
    const h = autoHarness((p) =>
      p.action.kind === 'send' && p.action.tier === 'rich'
        ? { ok: false, channelErrorCode: 400, error: 'Bad Request: rich message unsupported' }
        : okWithId(),
    );
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '**答案**' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    const finals = h.sent.filter((m) => m.payload.purpose === 'turn-final');
    expect(finals.map((m) => (m.payload.action as { tier?: string }).tier)).toEqual([
      'rich',
      'html',
    ]);
    expect(finals[0].payload.opId).not.toBe(finals[1].payload.opId);
    expect(finals[1].payload.action).toMatchObject({ text: '<b>答案</b>' });
    expect((finals[1].payload.action as { effectId?: string }).effectId).toBeUndefined();
  });

  it.each([
    [403, 'Forbidden'],
    [429, 'Too Many Requests'],
  ])('Rich 收到其它确定 4xx(%i) → 同样回落 HTML, 不交回服务端', async (code, error) => {
    const h = autoHarness((p) =>
      p.action.kind === 'send' && p.action.tier === 'rich'
        ? { ok: false, channelErrorCode: code, error }
        : okWithId(),
    );
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(THROTTLE_MS * 10);
    await expect(done).resolves.toBe(true);
    const tiers = h.sent
      .filter((m) => m.payload.purpose === 'turn-final')
      .map((m) => (m.payload.action as { tier?: string }).tier);
    expect(tiers.at(-1)).toBe('html');
  });

  it('Rich 遇服务端自判拒绝码(无渠道错误码) → 不回落, 交回服务端', async () => {
    const h = autoHarness((p) =>
      p.purpose === 'turn-final' ? { ok: false, errorCode: 'PERSIST_FAILED' } : okWithId(),
    );
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(0);
    await expect(done).resolves.toBe(false);
    expect(h.sent.filter((m) => m.payload.purpose === 'turn-final')).toHaveLength(1);
  });

  it('长正文按个人 bot 同一分段逐段发布, finalPart 递增', async () => {
    const h = autoHarness((p) =>
      p.action.kind === 'send' && p.action.tier === 'rich'
        ? { ok: false, channelErrorCode: 404, error: 'Not Found' }
        : okWithId(),
    );
    const longText = Array.from({ length: 4 }, (_, i) => `段落 ${i} ${'字'.repeat(2000)}`).join(
      '\n\n',
    );
    const done = h.carrier.publishFinal({ status: 'ok', finalText: longText });
    await advance(0);
    await expect(done).resolves.toBe(true);
    const finals = h.sent.filter(
      (m) =>
        m.payload.purpose === 'turn-final' &&
        !(m.payload.action.kind === 'send' && m.payload.action.tier === 'rich'),
    );
    const parts = finals.map((m) => m.payload.finalPart);
    expect(parts).toEqual([...parts].sort((a, b) => a! - b!));
    expect(new Set(parts).size).toBe(parts.length);
    expect(finals.filter((m) => m.payload.action.kind === 'send').length).toBeGreaterThan(1);
  });

  it('终稿回执一直未知 → 同 opId 同正文有界重发对账, 仍未知才不确认(交回服务端)', async () => {
    const h = autoHarness((p) => (p.purpose === 'turn-final' ? null : okWithId()));
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(5_000);
    await expect(done).resolves.toBe(false);
    const finals = h.sent.filter((m) => m.payload.purpose === 'turn-final');
    expect(finals).toHaveLength(3);
    expect(finals[1].payload).toEqual(finals[0].payload);
    expect(finals[2].payload).toEqual(finals[0].payload);
  });

  it('终稿回执未知、重发时服务端回显原结果 → 对上账, 照常确认', async () => {
    let seen = 0;
    const h = autoHarness((p) => {
      if (p.purpose !== 'turn-final') return okWithId();
      seen += 1;
      return seen === 1 ? { ok: false, errorCode: MESSAGE_OP_ERROR_OUTCOME_UNKNOWN } : okWithId();
    });
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    const finals = h.sent.filter((m) => m.payload.purpose === 'turn-final');
    expect(finals).toHaveLength(2);
    expect(finals[1].payload.opId).toBe(finals[0].payload.opId);
  });

  it('TURN_UNAVAILABLE → 不确认, 之后不再出站', async () => {
    const h = autoHarness(() => ({ ok: false, errorCode: 'TURN_UNAVAILABLE' }));
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(0);
    await expect(done).resolves.toBe(false);
    const count = h.sent.length;
    h.carrier.update('迟到');
    await advance(THROTTLE_MS * 2);
    expect(h.sent).toHaveLength(count);
  });

  it('私聊草稿模式: 进度与终稿都被收回 → 只试一次终稿 op, 不回落纯文本, 交回服务端', async () => {
    const h = autoHarness((p) =>
      p.purpose === 'turn-progress'
        ? { ok: false, errorCode: MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE }
        : { ok: false, errorCode: 'TURN_UNAVAILABLE' },
    );
    h.carrier.update('工作中');
    await advance(THROTTLE_MS);
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(0);
    await expect(done).resolves.toBe(false);
    expect(h.sent.filter((m) => m.payload.purpose === 'turn-final')).toHaveLength(1);
  });

  it('进度被服务端收回后, 终稿是否可发由终稿 op 自己的回执决定(本端不预判)', async () => {
    const h = autoHarness((p) =>
      p.purpose === 'turn-progress'
        ? { ok: false, errorCode: MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE }
        : okWithId(),
    );
    h.carrier.update('工作中');
    await advance(THROTTLE_MS);
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    expect(h.sent.filter((m) => m.payload.purpose === 'turn-final')).toHaveLength(1);
  });
});

function editQuotaPerMinute(limit: number) {
  const accepted: number[] = [];
  return (): { ok: boolean; channelErrorCode?: number; retryAfterMs?: number } => {
    const now = Date.now();
    while (accepted.length > 0 && accepted[0]! <= now - 60_000) accepted.shift();
    if (accepted.length < limit) {
      accepted.push(now);
      return { ok: true };
    }
    return {
      ok: false,
      channelErrorCode: 429,
      retryAfterMs: Math.ceil((accepted[0]! + 60_000 - now) / 1000) * 1000,
    };
  };
}

describe('官方 Telegram 进度限流反馈', () => {
  const editsOf = (sent: HookMessageOpMessage[]) =>
    sent.filter((m) => m.payload.purpose === 'turn-progress' && m.payload.action.kind === 'edit');

  it('持续更新遇到限流后降低本轮刷新频率, 不在冷却后立刻回到原频率', async () => {
    const quota = editQuotaPerMinute(20);
    let rejected = 0;
    const h = autoHarness((p) => {
      if (p.action.kind !== 'edit') return okWithId();
      const result = quota();
      if (!result.ok) rejected += 1;
      return result;
    });
    for (let second = 0; second < 600; second += 1) {
      h.carrier.update(`第 ${second} 帧`);
      await advance(1_000);
    }
    expect(rejected).toBeGreaterThan(0);
    expect(rejected).toBeLessThanOrEqual(2);
    await advance(12_000);
    expect(editsOf(h.sent).at(-1)!.payload.action).toMatchObject({ text: '第 599 帧' });
    h.carrier.close();
  });

  it('重复 429 时每次都等满服务端给的时间, 冷却后只发最新一帧', async () => {
    let limitedLeft = 3;
    const at: number[] = [];
    const h = autoHarness((p) => {
      if (p.action.kind !== 'edit') return okWithId();
      at.push(Date.now());
      limitedLeft -= 1;
      return limitedLeft >= 0
        ? { ok: false, channelErrorCode: 429, retryAfterMs: 20_000 }
        : { ok: true };
    });
    h.carrier.update('首帧');
    await advance(THROTTLE_MS);
    for (let second = 0; second < 70; second += 1) {
      h.carrier.update(`第 ${second} 帧`);
      await advance(1_000);
    }
    expect(at.slice(1, 4).map((t, i) => t - at[i]!)).toEqual([20_000, 20_000, 20_000]);
    const texts = editsOf(h.sent).map((m) => (m.payload.action as { text: string }).text);
    expect(new Set(texts).size).toBe(texts.length);
    h.carrier.close();
  });

  it('短等待连续拒绝且没有新内容: 只自动补发一次, 有新内容才恢复并合并到最新', async () => {
    let limited = true;
    const at: number[] = [];
    const h = autoHarness((p) => {
      if (p.action.kind !== 'edit') return okWithId();
      at.push(Date.now());
      return limited ? { ok: false, channelErrorCode: 429, retryAfterMs: 1_000 } : { ok: true };
    });
    h.carrier.update('开始');
    await advance(THROTTLE_MS);
    h.carrier.update('唯一进度');
    await advance(60_000);
    expect(at).toHaveLength(2);
    expect(at[1]! - at[0]!).toBe(THROTTLE_MS * 2);
    expect(vi.getTimerCount()).toBe(0);

    limited = false;
    h.carrier.update('恢复 1');
    h.carrier.update('恢复 2');
    await advance(60_000);
    expect(at).toHaveLength(3);
    expect(editsOf(h.sent).at(-1)!.payload.action).toMatchObject({ text: '恢复 2' });
    expect(vi.getTimerCount()).toBe(0);
    h.carrier.close();
  });

  it('短等待连续拒绝且持续更新: 间隔逐次放宽到上限, 不按短等待高频重试', async () => {
    const at: number[] = [];
    const h = autoHarness((p) => {
      if (p.action.kind !== 'edit') return okWithId();
      at.push(Date.now());
      return { ok: false, channelErrorCode: 429, retryAfterMs: 1_000 };
    });
    h.carrier.update('开始');
    await advance(THROTTLE_MS);
    for (let second = 0; second < 60; second += 1) {
      h.carrier.update(`第 ${second} 帧`);
      await advance(1_000);
    }
    expect(at.slice(1).map((t, i) => t - at[i]!)).toEqual([3_000, 6_000, 12_000, 12_000, 12_000, 12_000]);
    h.carrier.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['send', 'edit'] as const)(
    '等待在途进度 %s 时才收到越过交接期限的限流: 不发终稿, 立即交回服务端',
    async (kind) => {
      const h = harness();
      h.carrier.update('首帧');
      await advance(THROTTLE_MS);
      if (kind === 'edit') {
        h.reply({ ok: true, messageId: '1' });
        await flushMicrotasks();
        h.carrier.update('第二帧');
        await advance(THROTTLE_MS);
      }
      const count = h.sent.length;
      expect(h.last().payload.action.kind).toBe(kind);
      const completed = vi.fn();
      const done = h.carrier.publishFinal({ status: 'ok', finalText: '完整答案' }).then(completed);
      await advance(0);
      expect(completed).not.toHaveBeenCalled();
      h.reply({ ok: false, errorCode: MESSAGE_OP_ERROR_RATE_LIMITED, retryAfterMs: 937_000 });
      await advance(0);
      expect(completed).toHaveBeenCalledWith(false);
      await done;
      await advance(3_600_000);
      expect(h.sent).toHaveLength(count);
    },
  );

  it('等待在途进度时收到短限流: 终稿随即发布, 不等这段冷却', async () => {
    const h = harness();
    h.carrier.update('首帧');
    await advance(THROTTLE_MS);
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '完整答案' });
    await advance(0);
    h.reply({ ok: false, errorCode: MESSAGE_OP_ERROR_RATE_LIMITED, retryAfterMs: 22_000 });
    await advance(0);
    expect(h.last().payload.purpose).toBe('turn-final');
    h.reply({ ok: true, messageId: '9' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    expect(h.sent).toHaveLength(2);
  });

  it('进度冷却期间收到最终结果: 立即发布一次, 冷却结束后不再补旧进度', async () => {
    const h = autoHarness((p) =>
      p.action.kind === 'edit'
        ? { ok: false, channelErrorCode: 429, retryAfterMs: 22_000 }
        : okWithId(),
    );
    h.carrier.update('首帧');
    await advance(THROTTLE_MS);
    h.carrier.update('第二帧');
    await advance(THROTTLE_MS);
    expect(editsOf(h.sent)).toHaveLength(1);
    const completed = vi.fn();
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '完整答案' }).then(completed);
    await advance(0);
    expect(completed).toHaveBeenCalledWith(true);
    await done;
    await advance(120_000);
    expect(h.sent.filter((m) => m.payload.purpose === 'turn-final')).toHaveLength(1);
    expect(editsOf(h.sent)).toHaveLength(1);
  });

  it.each(['finish', 'close'] as const)('冷却期间 %s: 不提前请求, 也不留后台重试', async (end) => {
    const h = autoHarness((p) =>
      p.action.kind === 'edit'
        ? { ok: false, channelErrorCode: 429, retryAfterMs: 22_000 }
        : okWithId(),
    );
    h.carrier.update('首帧');
    await advance(THROTTLE_MS);
    h.carrier.update('第二帧');
    await advance(THROTTLE_MS);
    h.carrier.update('第三帧');
    const count = h.sent.length;
    h.carrier[end]();
    await advance(120_000);
    expect(h.sent).toHaveLength(count);
  });

  it('一轮被限流不影响另一聊天或另一轮次的刷新频率', async () => {
    const limited = autoHarness((p) =>
      p.action.kind === 'edit'
        ? { ok: false, channelErrorCode: 429, retryAfterMs: 22_000 }
        : okWithId(),
    );
    const other = autoHarness(() => okWithId());
    for (const h of [limited, other]) h.carrier.update('首帧');
    await advance(THROTTLE_MS);
    for (let i = 0; i < 4; i += 1) {
      for (const h of [limited, other]) h.carrier.update(`第 ${i} 帧`);
      await advance(THROTTLE_MS);
    }
    expect(editsOf(limited.sent)).toHaveLength(1);
    expect(editsOf(other.sent)).toHaveLength(4);
    limited.carrier.close();
    other.carrier.close();
  });

  it('首帧对账后的补写被限流: 冷却后补到最新帧, 终稿仍撤掉这条过程消息', async () => {
    let sends = 0;
    let edits = 0;
    const h = autoHarness((p) => {
      if (p.purpose === 'turn-final') return okWithId();
      if (p.action.kind === 'send') {
        sends += 1;
        return sends === 1
          ? { ok: false, errorCode: MESSAGE_OP_ERROR_OUTCOME_UNKNOWN }
          : { ok: true, messageId: '42' };
      }
      if (p.action.kind !== 'edit') return { ok: true };
      edits += 1;
      return edits === 1 ? { ok: false, channelErrorCode: 429, retryAfterMs: 20_000 } : { ok: true };
    });
    h.carrier.update('A');
    await advance(THROTTLE_MS);
    h.carrier.update('A 继续');
    await advance(THROTTLE_MS);
    expect(edits).toBe(1);
    await advance(20_000);
    expect(sends).toBe(2);
    expect(editsOf(h.sent).at(-1)!.payload.action).toMatchObject({
      messageId: '42',
      text: 'A 继续',
    });
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '答案' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    expect(h.sent.at(-1)!.payload.action).toMatchObject({ kind: 'delete', messageId: '42' });
  });
});

describe('isClientFinalEligible', () => {
  it('只覆盖成功、非空、非 NO_REPLY、不带附件的轮次', () => {
    expect(isClientFinalEligible({ status: 'ok', finalText: '答案' })).toBe(true);
    expect(isClientFinalEligible({ status: 'error', finalText: '答案' })).toBe(false);
    expect(isClientFinalEligible({ status: 'cancelled', finalText: '答案' })).toBe(false);
    expect(isClientFinalEligible({ status: 'ok', finalText: '  ' })).toBe(false);
    expect(isClientFinalEligible({ status: 'ok', finalText: ' NO_REPLY ' })).toBe(false);
    expect(
      isClientFinalEligible({
        status: 'ok',
        finalText: '答案',
        attachments: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'AA' }],
      }),
    ).toBe(false);
    expect(isClientFinalEligible({ status: 'ok', finalText: '答案', attachments: [] })).toBe(true);
  });
});

describe('官方共享 Bot 群聊署名(telegramTurnCarrier)', () => {
  it('群聊进度与终稿均带斜体所属用户署名（去 @、按 locale），私聊一律不加', async () => {
    const group = autoHarness(() => okWithId(), {
      directMessage: false,
      ownerName: '@DashHuang',
      locale: 'zh-CN',
    });
    group.carrier.update('**工作中**');
    await advance(THROTTLE_MS);
    expect(group.sent[0]!.payload.action).toMatchObject({
      kind: 'send',
      tier: 'html',
      text: '<b>工作中</b>\n\n<i>— DashHuang 的 Cindy</i>',
    });
    const doneGroup = group.carrier.publishFinal({ status: 'ok', finalText: '完成' });
    await advance(0);
    await expect(doneGroup).resolves.toBe(true);
    expect(group.sent[1]!.payload.action).toMatchObject({
      kind: 'send',
      tier: 'rich',
      text: '完成\n\n*— DashHuang 的 Cindy*',
    });
    expect((group.sent[1]!.payload.action as { text: string }).text).not.toContain('@');

    const dm = autoHarness(() => okWithId(), {
      directMessage: true,
      ownerName: 'Dash',
      locale: 'zh-CN',
    });
    dm.carrier.update('**工作中**');
    await advance(THROTTLE_MS);
    expect(dm.sent[0]!.payload.action).toMatchObject({
      text: '<b>工作中</b>',
    });
    const doneDm = dm.carrier.publishFinal({ status: 'ok', finalText: '完成' });
    await advance(0);
    await expect(doneDm).resolves.toBe(true);
    expect(dm.sent[1]!.payload.action).toMatchObject({
      text: '完成',
    });

    const enGroup = autoHarness(() => okWithId(), {
      directMessage: false,
      ownerName: 'Dash',
      locale: 'en',
    });
    const doneEn = enGroup.carrier.publishFinal({ status: 'ok', finalText: 'Done' });
    await advance(0);
    await expect(doneEn).resolves.toBe(true);
    expect(enGroup.sent[0]!.payload.action).toMatchObject({
      text: "Done\n\n*— Dash's Cindy*",
    });
  });

  it('长消息分片只在最后一片末尾加一次署名，前片不重复；HTML 400 回落纯文本不露星号', async () => {
    const h = autoHarness((p) => {
      if (p.action.kind === 'send' && p.action.tier === 'rich') {
        return { ok: false, channelErrorCode: 400, error: 'Bad Request: rich unsupported' };
      }
      if (p.action.kind === 'send' && p.action.tier === 'html' && (p.finalPart ?? 0) > 0) {
        return { ok: false, channelErrorCode: 400, error: "Bad Request: can't parse entities" };
      }
      return okWithId();
    }, { directMessage: false, ownerName: 'Dash', locale: 'zh-CN' });

    const longText = Array.from({ length: 4 }, (_, i) => `段落 ${i} ${'字'.repeat(1600)}`).join('\n\n');
    const done = h.carrier.publishFinal({ status: 'ok', finalText: longText });
    await advance(0);
    await expect(done).resolves.toBe(true);

    const acceptedFinals = h.sent.filter((m) => {
      if (m.payload.purpose !== 'turn-final' || m.payload.action.kind !== 'send') return false;
      if (m.payload.action.tier === 'rich') return false;
      if (m.payload.action.tier === 'html' && (m.payload.finalPart ?? 0) > 0) return false;
      return true;
    });
    expect(acceptedFinals.length).toBeGreaterThan(1);
    for (let i = 0; i < acceptedFinals.length - 1; i += 1) {
      const text = (acceptedFinals[i]!.payload.action as { text: string }).text;
      expect(text).not.toContain('Dash 的 Cindy');
    }
    const lastText = (acceptedFinals[acceptedFinals.length - 1]!.payload.action as { text: string }).text;
    expect(lastText).toContain('— Dash 的 Cindy');
    expect(lastText).not.toContain('*— Dash 的 Cindy*');
  });

  it('末尾代码块闭合后署名落在代码块之外；拿不到可读所属用户名或已有署名时不双署名', async () => {
    const h = autoHarness(
      (p) =>
        p.action.kind === 'send' && p.action.tier === 'rich'
          ? { ok: false, channelErrorCode: 400, error: 'rich unsupported' }
          : okWithId(),
      { directMessage: false, ownerName: 'Dash', locale: 'zh-CN' },
    );
    const done = h.carrier.publishFinal({ status: 'ok', finalText: '```ts\nconst a = 1;\n```' });
    await advance(0);
    await expect(done).resolves.toBe(true);
    const htmlFinal = h.sent.find(
      (m) => m.payload.purpose === 'turn-final' && m.payload.action.kind === 'send' && m.payload.action.tier === 'html',
    );
    expect((htmlFinal!.payload.action as { text: string }).text).toBe(
      '<pre><code class="language-ts">const a = 1;</code></pre>\n\n<i>— Dash 的 Cindy</i>',
    );

    const numericOwner = autoHarness(() => okWithId(), {
      directMessage: false,
      ownerName: '435427284',
    });
    await expect(
      numericOwner.carrier.publishFinal({ status: 'ok', finalText: '完成' }),
    ).resolves.toBe(true);
    expect(numericOwner.sent[0]!.payload.action).toMatchObject({ text: '完成' });

    const alreadySigned = autoHarness(() => okWithId(), {
      directMessage: false,
      ownerName: 'Dash',
    });
    await expect(
      alreadySigned.carrier.publishFinal({ status: 'ok', finalText: '完成\n\n*— Dash 的 Cindy*' }),
    ).resolves.toBe(true);
    expect(alreadySigned.sent[0]!.payload.action).toMatchObject({
      text: '完成\n\n*— Dash 的 Cindy*',
    });
  });
});
