import { describe, expect, it, vi } from 'vitest';

import {
  HOOK_FEATURE_MESSAGE_OPS,
  type HookMessage,
  type TelegramEmojiReactions,
} from '@cindy/slack-hook-protocol';
import { PROCESSING_REACTION_POOL, EXPRESSIVE_ERROR_POOL } from '@cindy/im';

import { createAckReactions, type AckReactionTask } from '../ackReactions';

const CONN = 'telegram';
const TASK: AckReactionTask = {
  connectionId: CONN,
  requestId: 'req-1',
  externalKey: 'telegram:group:bot:-100200:user-7',
  triggerMessageId: '55',
};

function harness(
  features: readonly string[] = [HOOK_FEATURE_MESSAGE_OPS],
  emojiReactions: TelegramEmojiReactions | null = 'minimal',
  random: () => number = () => 0,
) {
  const sent: HookMessage[] = [];
  const send = vi.fn((m: HookMessage) => {
    sent.push(m);
    return true;
  });
  const warn = vi.fn();
  let mode = emojiReactions;
  const serverFeatures = new Map<string, readonly string[]>([[CONN, features]]);
  const reactions = createAckReactions({
    serverFeatures,
    emojiReactions: () => mode,
    random,
    log: { info: () => undefined, warn },
  });
  return {
    reactions,
    send,
    sent,
    warn,
    serverFeatures,
    setMode(next: TelegramEmojiReactions | null) {
      mode = next;
    },
  };
}

function opOf(message: HookMessage): {
  opId: string;
  action: { kind: string; targetMessageId?: string; emoji?: string };
  scope: { externalKey: string };
} {
  expect(message.type).toBe('msg.op');
  return message.payload as never;
}

describe('官方 bot ack 表情', () => {
  it('受理时打 👀, 收口时撤销 —— 与个人 bot 的 minimal 档同语义', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', h.send);
    expect(h.sent).toHaveLength(2);
    expect(opOf(h.sent[0]).action).toMatchObject({
      kind: 'react',
      targetMessageId: '55',
      emoji: '👀',
    });
    expect(opOf(h.sent[1]).action).toMatchObject({ emoji: '' });
  });

  it('失败收口换 👎; 用户主动取消不算失败, 撤销表情', () => {
    const err = harness();
    err.reactions.onFinished(TASK, 'error', err.send);
    expect(opOf(err.sent[0]).action).toMatchObject({ emoji: '👎' });

    const cancelled = harness();
    cancelled.reactions.onFinished(TASK, 'cancelled', cancelled.send);
    expect(opOf(cancelled.sent[0]).action).toMatchObject({ emoji: '' });
  });

  it.each(PROCESSING_REACTION_POOL)('processing uses %s and completion clears it', (emoji) => {
    const index = PROCESSING_REACTION_POOL.indexOf(emoji);
    const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'minimal', () => index / PROCESSING_REACTION_POOL.length);
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onStarted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', h.send);
    expect(h.sent.map((m) => opOf(m).action.emoji)).toEqual(['👀', emoji, '']);
    expect(opOf(h.sent[1]).opId).toBe('req-1:processing');
  });

  it('幂等键由 requestId 派生 —— 断连重发不会重复打表情', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', h.send);
    expect(opOf(h.sent[0]).opId).toBe('req-1:ack');
    expect(opOf(h.sent[1]).opId).toBe('req-1:final');
  });

  it('老 server 没宣告 msg-op-v1 → 一帧都不发', () => {
    const old = harness([]);
    old.reactions.onAccepted(TASK, old.send);
    old.reactions.onFinished(TASK, 'ok', old.send);
    expect(old.send).not.toHaveBeenCalled();
    expect(old.reactions.supports(CONN)).toBe(false);
  });

  it('server 没下发触发消息 id → 跳过, 不猜一个 id', () => {
    const h = harness();
    h.reactions.onAccepted({ ...TASK, triggerMessageId: null }, h.send);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('scope 只带 externalKey —— 寻址权在服务端', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    expect(opOf(h.sent[0]).scope).toEqual({ externalKey: TASK.externalKey });
  });

  describe('表情档位(与个人 bot 的三档同语义)', () => {
    it('off: 一个表情都不发, 含 👀 与终态', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'off');
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onFinished(TASK, 'ok', h.send);
      expect(h.send).not.toHaveBeenCalled();
    });

    it('minimal: 排队 👀，失败 👎', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'minimal');
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onFinished(TASK, 'error', h.send);
      expect(opOf(h.sent[0]).action.emoji).toBe('👀');
      expect(opOf(h.sent[1]).action.emoji).toBe('👎');
    });

    it('expressive: 成功撤销，失败取错误变体池', () => {
      const ok = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0.5);
      ok.reactions.onAccepted(TASK, ok.send);
      ok.reactions.onFinished(TASK, 'ok', ok.send);
      expect(opOf(ok.sent[0]).action.emoji).toBe('👀');
      expect(opOf(ok.sent[1]).action.emoji).toBe('');

      const failed = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0.5);
      failed.reactions.onFinished(TASK, 'error', failed.send);
      expect(EXPRESSIVE_ERROR_POOL).toContain(opOf(failed.sent[0]).action.emoji);
    });

    it('未收到服务端下发时按协议基线 minimal', () => {
      const sent: HookMessage[] = [];
      const reactions = createAckReactions({
        serverFeatures: new Map([[CONN, [HOOK_FEATURE_MESSAGE_OPS]]]),
        log: { info: () => undefined, warn: vi.fn() },
      });
      reactions.onFinished(TASK, 'ok', (m) => {
        sent.push(m);
        return true;
      });
      expect(opOf(sent[0]).action.emoji).toBe('');
    });
  });

  describe('断线与受限表情', () => {
    it.each(['minimal', 'expressive'] as const)('%s processing falls back once and never replays on reconnect', mode => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], mode, () => 0.5);
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onStarted(TASK, h.send);
      h.reactions.onResult({ opId: 'req-1:processing', ok: false, error: 'REACTION_INVALID' }, () => h.send);
      expect(h.sent.map(m => opOf(m).action.emoji)).toEqual(['👀', '🤓', '🤔']);
      expect(opOf(h.sent[2]).opId).toBe('req-1:processing-fallback');
      h.reactions.onResult({ opId: 'req-1:processing', ok: false, error: 'REACTION_INVALID' }, () => h.send);
      h.reactions.onResult({ opId: 'req-1:processing-fallback', ok: false, error: 'REACTION_INVALID' }, () => h.send);
      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(3);
      h.reactions.onFinished(TASK, 'ok', h.send);
      expect(opOf(h.sent[3]).action.emoji).toBe('');
    });

    it.each(['ok', 'cancelled', 'error', 'teardown', 'reset', 'success', 'off'] as const)(
      'does not apply a late processing fallback after %s', reason => {
        const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'minimal', () => 0.5);
        h.reactions.onStarted(TASK, h.send);
        if (reason === 'teardown') h.reactions.onAccountTeardown(() => h.send);
        else if (reason === 'reset') h.reactions.reset();
        else if (reason === 'success') h.reactions.onResult({ opId: 'req-1:processing', ok: true });
        else if (reason === 'off') h.setMode('off');
        else h.reactions.onFinished(TASK, reason, h.send);
        const count = h.sent.length;
        h.reactions.onResult({ opId: 'req-1:processing', ok: false, error: 'REACTION_INVALID' }, () => h.send);
        expect(h.sent).toHaveLength(count);
      },
    );

    it('does not retry a base processing emoji or an unsent variant', () => {
      for (const random of [0, 0.5]) {
        const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'minimal', () => random);
        h.reactions.onStarted(TASK, random === 0 ? h.send : () => false);
        const count = h.sent.length;
        h.reactions.onResult({ opId: 'req-1:processing', ok: false, error: 'REACTION_INVALID' }, () => h.send);
        expect(h.sent).toHaveLength(count);
      }
    });

    it('终态送不出去 → 重连时补发, 不让消息永远挂着 👀', () => {
      const h = harness();
      const offline = vi.fn(() => false);
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onFinished(TASK, 'ok', offline);
      expect(h.sent).toHaveLength(1);

      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(2);
      expect(opOf(h.sent[1]).action.emoji).toBe('');
      expect(opOf(h.sent[1]).opId).toBe('req-1:final');
    });

    it('补发只补自己那条连接的; 拿到成功回执前一直补, 拿到就停', () => {
      const h = harness();
      h.reactions.onFinished(TASK, 'ok', vi.fn(() => false));
      h.reactions.onReconnected('another-conn', h.send);
      expect(h.send).not.toHaveBeenCalled();

      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(1);
      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(2);
      expect(opOf(h.sent[1]).opId).toBe('req-1:final');

      h.reactions.onResult({ opId: 'req-1:final', ok: true, messageId: '55' });
      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(2);
    });

    it('发出去但没等到回执 → 重连照样补(本地入队不算送达)', () => {
      const h = harness();
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onFinished(TASK, 'ok', h.send);
      expect(h.sent).toHaveLength(2);
      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(3);
      expect(opOf(h.sent[2]).opId).toBe('req-1:final');
    });

    it('服务端明确拒绝且无可回落 → 出表, 不反复重发', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'minimal');
      h.reactions.onFinished(TASK, 'ok', h.send);
      h.reactions.onResult({ opId: 'req-1:final', ok: false, error: 'message not in lane' });
      h.reactions.onReconnected(CONN, h.send);
      expect(h.sent).toHaveLength(1);
      expect(h.warn).toHaveBeenCalled();
    });

    it('expressive 的表情被群拒绝 → 换新幂等键回落基础款', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0.5);
      h.reactions.onFinished(TASK, 'error', h.send);
      const firstOpId = opOf(h.sent[0]).opId;
      h.reactions.onResult({ opId: firstOpId, ok: false, error: 'REACTION_INVALID' }, () => h.send);
      expect(h.sent).toHaveLength(2);
      expect(opOf(h.sent[1]).action.emoji).toBe('👎');
      expect(opOf(h.sent[1]).opId).toBe('req-1:final-fallback');
      expect(opOf(h.sent[1]).opId).not.toBe(firstOpId);
    });

    it('基础款再被拒就认了 —— 不无限回落', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0.5);
      h.reactions.onFinished(TASK, 'error', h.send);
      const firstOpId = opOf(h.sent[0]).opId;
      h.reactions.onResult({ opId: firstOpId, ok: false, error: 'x' }, () => h.send);
      h.reactions.onResult(
        { opId: 'req-1:final-fallback', ok: false, error: 'x' },
        () => h.send,
      );
      expect(h.sent).toHaveLength(2);
    });

    it('成功回执后出回落表 —— 不让跑完的任务长期占着内存', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0.5);
      h.reactions.onFinished(TASK, 'error', h.send);
      h.reactions.onResult({ opId: 'req-1:final', ok: true, messageId: '55' }, () => h.send);
      h.reactions.onResult({ opId: 'req-1:final', ok: false, error: 'x' }, () => h.send);
      expect(h.sent).toHaveLength(1);
    });

    it('reset 清掉待补发与回落表(账号切换)', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0.5);
      h.reactions.onFinished(TASK, 'ok', vi.fn(() => false));
      h.reactions.reset();
      h.reactions.onReconnected(CONN, h.send);
      expect(h.send).not.toHaveBeenCalled();
    });

    it('minimal 档的失败不回落 —— 基础款没有更基础的可退', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'minimal');
      h.reactions.onFinished(TASK, 'ok', h.send);
      h.reactions.onResult({ opId: 'req-1:final', ok: false, error: 'x' }, () => h.send);
      expect(h.sent).toHaveLength(1);
      expect(h.warn).toHaveBeenCalled();
    });
  });

  describe('档位未就绪与中途切换', () => {
    it('有效档位还不知道(null) → 一帧不发; 落定后照常', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], null);
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onFinished(TASK, 'ok', h.send);
      expect(h.send).not.toHaveBeenCalled();

      h.setMode('minimal');
      h.reactions.onAccepted(TASK, h.send);
      expect(opOf(h.sent[0]).action.emoji).toBe('👀');
    });

    it('打过 👀 之后用户切到 off → 撤销那个 👀, 不留在处理中', () => {
      const h = harness();
      h.reactions.onAccepted(TASK, h.send);
      h.setMode('off');
      h.reactions.onFinished(TASK, 'ok', h.send);
      expect(h.sent).toHaveLength(2);
      expect(opOf(h.sent[1]).action).toMatchObject({ targetMessageId: '55', emoji: '' });
    });

    it('全程 off → 收口时也什么都不发(没打过就没有要收的)', () => {
      const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'off');
      h.reactions.onAccepted(TASK, h.send);
      h.reactions.onFinished(TASK, 'ok', h.send);
      expect(h.send).not.toHaveBeenCalled();
    });
  });

  it('能力降级: 新 welcome 没有 msg-op-v1 → 新任务不发, 待补发也作废', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', vi.fn(() => false));
    expect(h.sent).toHaveLength(1);

    h.serverFeatures.set(CONN, []);
    h.reactions.onReconnected(CONN, h.send);
    expect(h.sent).toHaveLength(1);
    h.reactions.onAccepted({ ...TASK, requestId: 'req-2' }, h.send);
    expect(h.sent).toHaveLength(1);
    expect(h.reactions.supports(CONN)).toBe(false);
  });

  it('断线期间切到 off → 重连补的是撤销, 不是原终态', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', vi.fn(() => false));
    h.setMode('off');
    h.reactions.onReconnected(CONN, h.send);
    expect(h.sent).toHaveLength(2);
    expect(opOf(h.sent[1]).action).toMatchObject({ targetMessageId: '55', emoji: '' });
    h.reactions.onResult({ opId: 'req-1:final', ok: true, messageId: '55', error: null }, () => h.send);
    h.reactions.onReconnected(CONN, h.send);
    expect(h.sent).toHaveLength(2);
  });

  it('账号停用: 打过 👀 而终态没人发的任务, 停用时撤销那个 👀', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    expect(h.sent).toHaveLength(1);
    h.reactions.onAccountTeardown(() => h.send);
    expect(h.sent).toHaveLength(2);
    expect(opOf(h.sent[1]).action).toMatchObject({ targetMessageId: '55', emoji: '' });
    h.reactions.reset();
  });

  it('账号停用: 终态在途(没等到回执)的再发一次, 不静默丢', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', h.send);
    expect(h.sent).toHaveLength(2);
    h.reactions.onAccountTeardown(() => h.send);
    expect(h.sent).toHaveLength(3);
    expect(opOf(h.sent[2]).opId).toBe('req-1:final');
    expect(opOf(h.sent[2]).action.emoji).toBe('');
    h.reactions.reset();
  });

  it('回落发(:final-fallback)进了待补发后, 重发保持原 opId', () => {
    const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0);
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'error', h.send);
    h.reactions.onResult(
      { opId: 'req-1:final', ok: false, messageId: null, error: 'REACTION_INVALID' },
      () => h.send,
    );
    const fallbackIdx = h.sent.length - 1;
    expect(opOf(h.sent[fallbackIdx]).opId).toBe('req-1:final-fallback');
    h.reactions.onReconnected(CONN, h.send);
    expect(opOf(h.sent[h.sent.length - 1]).opId).toBe('req-1:final-fallback');
    h.reactions.onAccountTeardown(() => h.send);
    const teardownOps = h.sent.slice(fallbackIdx + 1).map((m) => opOf(m).opId);
    expect(teardownOps).not.toContain('req-1:final');
    h.reactions.reset();
  });

  it('待收口表淘汰最旧项时, 同键的回落记录一起清', () => {
    const h = harness([HOOK_FEATURE_MESSAGE_OPS], 'expressive', () => 0);
    for (let i = 0; i < 501; i += 1) {
      const task = { ...TASK, requestId: `bulk-${i}` };
      h.reactions.onAccepted(task, h.send);
      h.reactions.onFinished(task, 'error', h.send);
    }
    const before = h.sent.length;
    h.reactions.onResult(
      { opId: 'bulk-0:final', ok: false, messageId: null, error: 'REACTION_INVALID' },
      () => h.send,
    );
    expect(h.sent.length).toBe(before);
    h.reactions.reset();
  });

  it('能力快照还没到时不丢待补发 —— 只有明确降级才作废', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', vi.fn(() => false));
    h.serverFeatures.delete(CONN);
    h.reactions.onReconnected(CONN, h.send);
    expect(h.sent).toHaveLength(1);

    h.serverFeatures.set(CONN, [HOOK_FEATURE_MESSAGE_OPS]);
    h.reactions.onReconnected(CONN, h.send);
    expect(h.sent).toHaveLength(2);
    expect(opOf(h.sent[1]).action.emoji).toBe('');
  });

  it('补发时又断了 → 留着下次重连再补, 不丢', () => {
    const h = harness();
    h.reactions.onAccepted(TASK, h.send);
    h.reactions.onFinished(TASK, 'ok', vi.fn(() => false));
    h.reactions.onReconnected(CONN, vi.fn(() => false));
    expect(h.sent).toHaveLength(1);
    h.reactions.onReconnected(CONN, h.send);
    expect(h.sent).toHaveLength(2);
    expect(opOf(h.sent[1]).action.emoji).toBe('');
    expect(opOf(h.sent[1]).opId).toBe('req-1:final');
  });

  it('回执失败只记一行, 不抛不重试(表情是装饰, 不能影响任务)', () => {
    const h = harness();
    h.reactions.onResult({ opId: 'req-1:ack', ok: false, error: 'message not in lane' });
    expect(h.warn).toHaveBeenCalledTimes(1);
    h.reactions.onResult({ opId: 'req-1:final', ok: true, messageId: '55' });
    expect(h.warn).toHaveBeenCalledTimes(1);
  });
});
