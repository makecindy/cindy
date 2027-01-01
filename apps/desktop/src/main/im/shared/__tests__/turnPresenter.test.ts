import { describe, expect, it, vi } from 'vitest';

import { TELEGRAM_PERSONAL_CAPABILITIES } from '@cindy/im';
import type { AgentEvent } from '@cindy/maker-core';

import {
  composeProgressView,
  createProgressEmitter,
  createTurnPresenter,
  DEFAULT_PRESENTER_POLICY,
  PERSONAL_DRIVER_CAPABILITIES,
  PROGRESS_SNAPSHOT_MAX_CHARS,
  PROGRESS_THROTTLE_MS,
  progressDedupeBaseline,
  shouldEmitProgressFrame,
  type TurnProgressMeta,
} from '../turnPresenter';

function text(
  body: string,
  isFinal: boolean,
  extra: { source?: string; agentMeta?: { uuid?: string; requestId?: string } } = {},
): AgentEvent {
  return { type: 'text', data: { text: body, isFinal }, ...extra } as unknown as AgentEvent;
}

function toolUse(toolName: string, toolUseId: string): AgentEvent {
  return { type: 'tool_use', data: { toolName, toolUseId, input: {} } } as unknown as AgentEvent;
}

describe('composeProgressView — 过程区/正文合成骨架(两侧共用)', () => {
  it('有过程区时过程区在上、正文在下', () => {
    expect(composeProgressView('⚙️ 工作中', '答案')).toBe('⚙️ 工作中\n\n答案');
  });
  it('无过程区时只留正文', () => {
    expect(composeProgressView('', '答案')).toBe('答案');
  });
  it('有过程区、无正文时只留过程区', () => {
    expect(composeProgressView('⚙️ 工作中', '')).toBe('⚙️ 工作中');
  });
});

function status(data: Record<string, unknown>): AgentEvent {
  return { type: 'status', data: { status: 'Running', isRunning: true, ...data } } as unknown as AgentEvent;
}

function speed(rate: number, tokens = 100): Record<string, unknown> {
  return { rate, average: rate, tokens, elapsedMs: 1_000, streaming: true };
}

describe('createTurnPresenter — status 事件带出头部 tok/s', () => {
  it('跟随宿主实测速度, 无读数的占位帧保留上一个值, 不可靠时隐藏', () => {
    const presenter = createTurnPresenter({ mode: 'buffer-replace', startedAt: 0 });
    presenter.applyToolUse(toolUse('Read', 'r1'));

    expect(presenter.applyStatus(status({ tokenSpeed: speed(116.4) }))).toBe(true);
    expect(presenter.activity.tokenRate).toBe(116);

    expect(presenter.applyStatus(status({}))).toBe(false);
    expect(presenter.applyStatus(status({ tokenSpeed: speed(0, 0) }))).toBe(false);
    expect(presenter.applyStatus(status({ tokenSpeed: { rate: 'fast' } }))).toBe(false);
    expect(presenter.activity.tokenRate).toBe(116);

    expect(presenter.applyStatus(status({ tokenSpeed: speed(297) }))).toBe(true);
    expect(presenter.composeRunning('').split('\n')[0]).toContain('· 297 tok/s');

    expect(
      presenter.applyStatus(status({ generationReliable: false, tokenSpeed: speed(300) })),
    ).toBe(true);
    expect(presenter.composeRunning('')).not.toContain('tok/s');
  });
});

describe('createTurnPresenter — buffer-replace 策略(个人 IM 渠道现有行为)', () => {
  it('isFinal 用该条全文整体替换缓冲, 流式增量追加', () => {
    const p = createTurnPresenter({ mode: 'buffer-replace' });
    p.applyText(text('前半', false));
    p.applyText(text('前半后半', true));
    p.applyText(text('，继续', false));
    expect(p.wholeText()).toBe('前半后半，继续');
    expect(p.finalText()).toBe('前半后半，继续');
    expect(p.progressBody()).toBe('前半后半，继续');
  });

  it('applyText 对非字符串 text 返回 false, 不落正文', () => {
    const p = createTurnPresenter({ mode: 'buffer-replace' });
    expect(p.applyText({ type: 'text', data: {} } as unknown as AgentEvent)).toBe(false);
    expect(p.wholeText()).toBe('');
  });

  it('replaceBody 整体替换(本地图片物化回写 / 收口重置)', () => {
    const p = createTurnPresenter({ mode: 'buffer-replace' });
    p.applyText(text('原文', true));
    p.replaceBody('物化后的文本');
    expect(p.wholeText()).toBe('物化后的文本');
    p.replaceBody('');
    expect(p.wholeText()).toBe('');
  });

  it('seal / markInteractionBoundary 在 buffer 模式下不改变正文(无消息边界切分)', () => {
    const p = createTurnPresenter({ mode: 'buffer-replace' });
    p.applyText(text('结论', true));
    p.seal();
    p.markInteractionBoundary();
    expect(p.wholeText()).toBe('结论');
    expect(p.finalText()).toBe('结论');
  });
});

describe('createTurnPresenter — finalized-segments 策略(官方 bot 现有行为)', () => {
  it('isFinal 逐条追加进已定稿段, 不整体替换; 多消息 turn 的正文全部保留', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    p.applyText(text('先回一句。', true, { source: 'codex' }));
    p.applyText(text('最终结论。', true, { source: 'codex' }));
    expect(p.wholeText()).toBe('先回一句。\n\n最终结论。');
  });

  it('progressBody 只展示当前 / 最后一条消息, 而非整轮', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    p.applyText(text('第一段。', true, { source: 'codex' }));
    p.applyText(text('第二段。', true, { source: 'codex' }));
    expect(p.progressBody()).toBe('第二段。');
  });

  it('progressBodyMode=whole 时进度发射器展示整轮累计正文', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      const p = createTurnPresenter({
        mode: 'finalized-segments',
        progressBodyMode: 'whole',
        onProgress: (frame) => void frames.push(frame),
      });
      p.applyText(text('第一段。', true, { source: 'codex' }));
      p.scheduleProgress();
      vi.advanceTimersByTime(0);
      p.applyText(text('第二段。', true, { source: 'codex' }));
      p.flushProgress();

      expect(frames.at(-1)).toContain('第一段。\n\n第二段。');
      p.stopProgress();
    } finally {
      vi.useRealTimers();
    }
  });

  it('whole 累计视图超过单帧上限时退回当前消息，不把最新答案截在末尾', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      const p = createTurnPresenter({
        mode: 'finalized-segments',
        progressBodyMode: 'whole',
        onProgress: (frame) => void frames.push(frame),
        policy: { ...DEFAULT_PRESENTER_POLICY, intermediateMaxRenderedChars: 12 },
      });
      p.applyText(text('很长的第一段内容。', true, { source: 'codex' }));
      p.applyText(text('最新答案。', true, { source: 'codex' }));
      p.flushProgress();

      expect(frames.at(-1)).toContain('最新答案。');
      expect(frames.at(-1)).not.toContain('很长的第一段内容。');
      p.stopProgress();
    } finally {
      vi.useRealTimers();
    }
  });

  it('claude 同一条消息(同 uuid)的相邻文本块连拼, 不同消息空行分隔', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    p.applyText(text('前半', true, { source: 'claude-code', agentMeta: { uuid: 'm1' } }));
    p.applyText(text('后半。', true, { source: 'claude-code', agentMeta: { uuid: 'm1' } }));
    p.applyText(text('第二条。', true, { source: 'claude-code', agentMeta: { uuid: 'm2' } }));
    p.seal();
    expect(p.finalText()).toBe('前半后半。\n\n第二条。');
  });

  it('envelope 缺 uuid 时按 requestId 认消息边界', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    p.applyText(text('结论: 分两块。', true, { source: 'claude-code', agentMeta: { requestId: 'msg_b' } }));
    p.applyText(text('第二块同一条。', true, { source: 'claude-code', agentMeta: { requestId: 'msg_b' } }));
    p.seal();
    expect(p.wholeText()).toBe('结论: 分两块。第二块同一条。');
  });

  it('claude result 的 fallbackTail(无 agentMeta)与已流增量原样接上, 不误判前缀', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    p.applyText(text('最终答案是 4', false));
    p.applyText(text('2。', true, { source: 'claude-code' }));
    p.seal();
    expect(p.wholeText()).toContain('最终答案是 42。');
    expect(p.wholeText()).not.toContain('4\n\n2');
  });

  it('finalText 按桌面消息流折叠动作前的短旁白, 保留动作后的正式答复', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    p.applyText(text('我先看看这个链接。', true, { source: 'claude-code', agentMeta: { uuid: 'a' } }));
    p.applyToolUse(toolUse('WebFetch', 'u1'));
    p.applyText(text('结论: 已停止维护。', true, { source: 'claude-code', agentMeta: { uuid: 'b' } }));
    p.seal();
    expect(p.finalText()).toBe('结论: 已停止维护。');
    expect(p.wholeText()).toContain('我先看看这个链接。');
  });

  it('replaceBody 在 finalized-segments 下不受支持, 显式失败', () => {
    const p = createTurnPresenter({ mode: 'finalized-segments' });
    expect(() => p.replaceBody('x')).toThrow(/does not support replaceBody/);
  });
});

describe('createProgressEmitter — trailing-edge 1.5s 节流骨架', () => {
  it('密集事件按 1.5s trailing-edge 合帧, 相同快照不重复发', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      let body = '';
      const emitter = createProgressEmitter(
        (t) => void frames.push(t),
        () => body,
      );
      body = 'a';
      emitter.schedule();
      body = 'ab';
      emitter.schedule();
      vi.advanceTimersByTime(1500);
      expect(frames).toEqual(['ab']);

      emitter.ensureTicker();
      vi.advanceTimersByTime(5000);
      expect(frames).toEqual(['ab']);

      body = 'abc';
      emitter.schedule();
      vi.advanceTimersByTime(1500);
      expect(frames).toEqual(['ab', 'abc']);

      emitter.stop();
      body = 'abcd';
      emitter.schedule();
      vi.advanceTimersByTime(5000);
      expect(frames).toEqual(['ab', 'abc']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('空快照不发帧', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      const emitter = createProgressEmitter(
        (t) => void frames.push(t),
        () => '',
      );
      emitter.schedule();
      vi.advanceTimersByTime(1500);
      expect(frames).toEqual([]);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flush 跳过剩余节流窗口并取消原 trailing timer', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      let body = '第一帧';
      const emitter = createProgressEmitter((t) => void frames.push(t), () => body);
      emitter.schedule();
      vi.advanceTimersByTime(0);
      expect(frames).toEqual(['第一帧']);

      body = '最后一帧';
      emitter.schedule();
      vi.advanceTimersByTime(100);
      expect(frames).toEqual(['第一帧']);
      emitter.flush();
      expect(frames).toEqual(['第一帧', '最后一帧']);

      vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
      expect(frames).toEqual(['第一帧', '最后一帧']);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DEFAULT_PRESENTER_POLICY — 两侧单一出处默认', () => {
  it('默认值 = 现有常量(零行为变化): 1500 trailing / 3800 max / lazy', () => {
    expect(DEFAULT_PRESENTER_POLICY.intermediateThrottleMs).toBe(PROGRESS_THROTTLE_MS);
    expect(DEFAULT_PRESENTER_POLICY.intermediateThrottleMs).toBe(1500);
    expect(DEFAULT_PRESENTER_POLICY.intermediateMaxRenderedChars).toBe(PROGRESS_SNAPSHOT_MAX_CHARS);
    expect(DEFAULT_PRESENTER_POLICY.intermediateMaxRenderedChars).toBe(3800);
    expect(DEFAULT_PRESENTER_POLICY.lazyPlaceholder).toBe(true);
  });
});

describe('PERSONAL_DRIVER_CAPABILITIES — 个人车道能力基线契约锚定', () => {
  it('声明个人车道现值(非官方默认, 车道差异见字段 TODO)', () => {
    expect(PERSONAL_DRIVER_CAPABILITIES).toEqual({
      progressSilent: true,
      typingKeepaliveMs: 4500,
      typingKeepaliveMaxMs: 5 * 60_000,
      linkPreviewDisabled: true,
      noReplyScope: 'all-turns',
      messageEffectIdSupported: false,
      threadIdDualSemantics: true,
      laneModel: 'per-chat',
    });
  });

  it('是 @cindy/im 的 re-export(单一出处, 不是复制的字面量)', () => {
    expect(PERSONAL_DRIVER_CAPABILITIES).toBe(TELEGRAM_PERSONAL_CAPABILITIES);
  });

  it('NO_REPLY 生效范围为 all-turns(哨兵在任何轮次都静默)', () => {
    expect(PERSONAL_DRIVER_CAPABILITIES.noReplyScope).toBe('all-turns');
  });

  it('typing 保活 4.5s 重发 / 5min 上限', () => {
    expect(PERSONAL_DRIVER_CAPABILITIES.typingKeepaliveMs).toBe(4500);
    expect(PERSONAL_DRIVER_CAPABILITIES.typingKeepaliveMaxMs).toBe(300_000);
  });
});

describe('progress 三槽去重基线 — pending ?? sending ?? lastSent(严格顺序)', () => {
  it('baseline 严格按 pending → sending → lastSent 取', () => {
    expect(progressDedupeBaseline({ pending: 'p', sending: 's', lastSent: 'l' })).toBe('p');
    expect(progressDedupeBaseline({ sending: 's', lastSent: 'l' })).toBe('s');
    expect(progressDedupeBaseline({ lastSent: 'l' })).toBe('l');
    expect(progressDedupeBaseline({})).toBeUndefined();
  });

  it('只完全相等才判重复(不发); 其余一律发', () => {
    expect(shouldEmitProgressFrame('ab', { lastSent: 'ab' })).toBe(false);
    expect(shouldEmitProgressFrame('abc', { lastSent: 'ab' })).toBe(true);
  });

  it('绝无前缀判据: 候选是基线前缀 / 基线是候选前缀都必须发', () => {
    expect(shouldEmitProgressFrame('ab', { lastSent: 'abc' })).toBe(true);
    expect(shouldEmitProgressFrame('abc', { lastSent: 'ab' })).toBe(true);
  });

  it('去重比对的是 pending 槽而非 lastSent(基线优先级生效)', () => {
    expect(shouldEmitProgressFrame('x', { pending: 'x', lastSent: 'y' })).toBe(false);
    expect(shouldEmitProgressFrame('y', { pending: 'x', lastSent: 'y' })).toBe(true);
  });
});

describe('createProgressEmitter — 自定义 policy(节流/上限/惰性)', () => {
  it('自定义 throttle 生效(第二帧受 500ms 窗口约束)', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      let body = '';
      const emitter = createProgressEmitter((t) => void frames.push(t), () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 500,
      });
      body = 'a';
      emitter.schedule();
      vi.advanceTimersByTime(0);
      expect(frames).toEqual(['a']);
      body = 'ab';
      emitter.schedule();
      vi.advanceTimersByTime(499);
      expect(frames).toEqual(['a']);
      vi.advanceTimersByTime(1);
      expect(frames).toEqual(['a', 'ab']);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('自定义 max 头部截断加省略号', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      let body = '';
      const emitter = createProgressEmitter((t) => void frames.push(t), () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateMaxRenderedChars: 5,
      });
      body = 'abcdefgh';
      emitter.schedule();
      vi.advanceTimersByTime(1500);
      expect(frames).toEqual(['abcd…']);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lazyPlaceholder=false 时正文清空会发空帧(lazy=true 则不发)', () => {
    vi.useFakeTimers();
    try {
      const eager: string[] = [];
      let eagerBody = 'a';
      const eagerEmitter = createProgressEmitter((t) => void eager.push(t), () => eagerBody, {
        ...DEFAULT_PRESENTER_POLICY,
        lazyPlaceholder: false,
      });
      eagerEmitter.schedule();
      vi.advanceTimersByTime(1500);
      eagerBody = '';
      eagerEmitter.schedule();
      vi.advanceTimersByTime(1500);
      expect(eager).toEqual(['a', '']);
      eagerEmitter.stop();

      const lazy: string[] = [];
      let lazyBody = 'a';
      const lazyEmitter = createProgressEmitter((t) => void lazy.push(t), () => lazyBody);
      lazyEmitter.schedule();
      vi.advanceTimersByTime(1500);
      lazyBody = '';
      lazyEmitter.schedule();
      vi.advanceTimersByTime(1500);
      expect(lazy).toEqual(['a']);
      lazyEmitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createProgressEmitter — 异步 sink 的真实三槽(pending/sending/lastSent)', () => {
  function asyncSink() {
    const emitted: string[] = [];
    const resolvers: Array<() => void> = [];
    const emit = (t: string): Promise<void> => {
      emitted.push(t);
      return new Promise<void>((resolve) => resolvers.push(() => resolve()));
    };
    return { emit, emitted, resolvers };
  }

  it('in-flight 期间到来的多帧压 pending 并只保留最新, settle 后提升发出', async () => {
    vi.useFakeTimers();
    try {
      const sink = asyncSink();
      let body = '';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });

      body = 'F1';
      emitter.schedule();
      vi.advanceTimersByTime(0);
      expect(sink.emitted).toEqual(['F1']);

      body = 'F2';
      emitter.schedule();
      vi.advanceTimersByTime(100);
      body = 'F3';
      emitter.schedule();
      vi.advanceTimersByTime(100);
      expect(sink.emitted).toEqual(['F1']);

      sink.resolvers[0]();
      await Promise.resolve();
      expect(sink.emitted).toEqual(['F1', 'F3']);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pending 与基线相等则不重发(三槽去重贯穿 in-flight)', async () => {
    vi.useFakeTimers();
    try {
      const sink = asyncSink();
      let body = '';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });
      body = 'X';
      emitter.schedule();
      vi.advanceTimersByTime(0);
      expect(sink.emitted).toEqual(['X']);

      emitter.schedule();
      vi.advanceTimersByTime(100);
      sink.resolvers[0]();
      await Promise.resolve();
      expect(sink.emitted).toEqual(['X']);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop 后 in-flight settle 不再冲刷 pending(收口丢弃迟到帧)', async () => {
    vi.useFakeTimers();
    try {
      const sink = asyncSink();
      let body = '';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });
      body = 'A';
      emitter.schedule();
      vi.advanceTimersByTime(0);
      body = 'B';
      emitter.schedule();
      vi.advanceTimersByTime(100);

      emitter.stop();
      sink.resolvers[0]();
      await Promise.resolve();
      expect(sink.emitted).toEqual(['A']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createProgressEmitter — async emit 失败/重试状态机(P2: reject 不污染 lastSent)', () => {
  function controllableSink() {
    const emitted: string[] = [];
    const settlers: Array<{ resolve: () => void; reject: () => void }> = [];
    const emit = (t: string): Promise<void> => {
      emitted.push(t);
      return new Promise<void>((resolve, reject) => {
        settlers.push({ resolve: () => resolve(), reject: () => reject(new Error('emit failed')) });
      });
    };
    return { emit, emitted, settlers };
  }
  const flush = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it('reject 不把失败帧记入 lastSent, 相同快照可重试(核心 P2)', async () => {
    vi.useFakeTimers();
    try {
      const sink = controllableSink();
      let body = 'F1';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });
      emitter.schedule();
      vi.advanceTimersByTime(0);
      expect(sink.emitted).toEqual(['F1']);

      sink.settlers[0].reject();
      await flush();

      emitter.schedule();
      vi.advanceTimersByTime(100);
      expect(sink.emitted).toEqual(['F1', 'F1']);
      sink.settlers[1].resolve();
      await flush();
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('成功送达后相同快照被去重(与失败重试相反, 证明 lastSent 是去重支点)', async () => {
    vi.useFakeTimers();
    try {
      const sink = controllableSink();
      let body = 'X';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });
      emitter.schedule();
      vi.advanceTimersByTime(0);
      sink.settlers[0].resolve();
      await flush();

      emitter.schedule();
      vi.advanceTimersByTime(100);
      expect(sink.emitted).toEqual(['X']);
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reject 时仍冲刷 in-flight 期间压入的 pending(更新帧发出, 不残留孤儿)', async () => {
    vi.useFakeTimers();
    try {
      const sink = controllableSink();
      let body = 'A';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });
      emitter.schedule();
      vi.advanceTimersByTime(0);
      expect(sink.emitted).toEqual(['A']);

      body = 'B';
      emitter.schedule();
      vi.advanceTimersByTime(100);

      sink.settlers[0].reject();
      await flush();
      expect(sink.emitted).toEqual(['A', 'B']);
      sink.settlers[1].resolve();
      await flush();
      emitter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop 后 in-flight reject 不冲刷 pending、不重试(收口丢弃)', async () => {
    vi.useFakeTimers();
    try {
      const sink = controllableSink();
      let body = 'A';
      const emitter = createProgressEmitter(sink.emit, () => body, {
        ...DEFAULT_PRESENTER_POLICY,
        intermediateThrottleMs: 100,
      });
      emitter.schedule();
      vi.advanceTimersByTime(0);
      body = 'B';
      emitter.schedule();
      vi.advanceTimersByTime(100);

      emitter.stop();
      sink.settlers[0].reject();
      await flush();
      expect(sink.emitted).toEqual(['A']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createTurnPresenter — cindy-ui rendering capability boundary', () => {
  const richBlock = '```cindy-ui\n'
    + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'h', kind: 'heading', props: { text: '实时摘要' } }) + '\n'
    + JSON.stringify({ seq: 2, op: 'create', id: 's', kind: 'steps', props: { items: [{ label: '拉取数据', status: 'done' }] } }) + '\n'
    + '```';

  it.each(['latest', 'whole'] as const)('projects cindy-ui in progress frames for external IM (%s) while keeping raw wholeText', (progressBodyMode) => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      const p = createTurnPresenter({
        mode: 'finalized-segments',
        progressBodyMode,
        onProgress: (frame) => void frames.push(frame),
      });
      p.applyText(text('```cindy', false));
      p.flushProgress();
      p.applyText(text('-ui\n{"version":1,"seq":1', false));
      p.flushProgress();
      expect(frames).toEqual([]);

      p.applyText(text(richBlock, true, { source: 'codex' }));
      p.flushProgress();
      expect(frames.at(-1)).toContain('### 实时摘要');
      expect(frames.at(-1)).toContain('✓ 拉取数据');
      expect(frames.join('\n')).not.toContain('cindy-ui');
      expect(frames.join('\n')).not.toContain('"op"');
      expect(p.wholeText()).toContain('```cindy-ui');
      p.stopProgress();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves raw cindy-ui when target client supports cindy-ui natively', () => {
    vi.useFakeTimers();
    try {
      const frames: string[] = [];
      const p = createTurnPresenter({
        mode: 'finalized-segments',
        renderCapabilities: { supportsCindyUi: true },
        onProgress: (frame) => void frames.push(frame),
      });
      p.applyText(text(richBlock, true, { source: 'codex' }));
      p.flushProgress();
      expect(frames.at(-1)).toBe(richBlock);
      p.stopProgress();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createTurnPresenter — task plan progress metadata and multi-turn events', () => {
  it.each(['deliver', 'retry', 'stop'] as const)(
    'preserves queued plan removal across asynchronous %s',
    async (outcome) => {
      const frames: Array<{ text: string; meta?: TurnProgressMeta }> = [];
      const settlers: Array<{ resolve: () => void; reject: () => void }> = [];
      let current: TurnProgressMeta = {
        textWithoutPlan: '',
        plan: { title: '检查文件', items: [{ content: '检查文件', status: 'in_progress' }] },
      };
      const emitter = createProgressEmitter(
        (frame, meta) => {
          frames.push({ text: frame, meta });
          return new Promise<void>((resolve, reject) => {
            settlers.push({ resolve, reject: () => reject(new Error('delivery failed')) });
          });
        },
        () => (current.plan ? '检查文件' : ''),
        DEFAULT_PRESENTER_POLICY,
        () => current,
      );
      try {
        emitter.flush();
        current = { textWithoutPlan: '', plan: null };
        emitter.flush();
        expect(frames).toHaveLength(1);
        if (outcome === 'stop') emitter.stop();
        settlers[0].resolve();
        await Promise.resolve();
        if (outcome === 'stop') {
          expect(frames).toHaveLength(1);
          return;
        }
        expect(frames[1]).toEqual({ text: '', meta: current });
        if (outcome === 'retry') {
          settlers[1].reject();
          await Promise.resolve();
          emitter.flush();
          expect(frames[2]).toEqual({ text: '', meta: current });
          settlers[2].resolve();
        } else settlers[1].resolve();
        await Promise.resolve();
        emitter.flush();
        expect(frames).toHaveLength(outcome === 'retry' ? 3 : 2);
      } finally {
        emitter.stop();
      }
    },
  );

  it.each(['flush', 'schedule', 'ticker'] as const)(
    'clears a plan-only progress frame through %s without emitting an initial placeholder',
    (trigger) => {
      vi.useFakeTimers();
      try {
        const frames: Array<{ text: string; meta?: TurnProgressMeta }> = [];
        const p = createTurnPresenter({
          mode: 'finalized-segments',
          onProgress: (frame, meta) => void frames.push({ text: frame, meta }),
        });
        const updatePlan = (plan: Array<{ step: string; status: string }>) =>
          p.applyToolUse({
            type: 'tool_use',
            data: { toolName: 'update_plan', input: { plan } },
          } as unknown as AgentEvent);
        const publish = () => {
          if (trigger === 'flush') p.flushProgress();
          else if (trigger === 'schedule') {
            p.scheduleProgress();
            vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
          } else {
            p.ensureProgressTicker();
            vi.advanceTimersByTime(5000 + PROGRESS_THROTTLE_MS);
          }
        };

        updatePlan([]);
        publish();
        expect(frames).toEqual([]);
        updatePlan([{ step: '检查文件', status: 'in_progress' }]);
        publish();
        expect(frames).toHaveLength(1);
        expect(frames[0].meta?.plan?.items).toEqual([
          { content: '检查文件', status: 'in_progress' },
        ]);

        updatePlan([]);
        publish();
        expect(frames).toHaveLength(2);
        expect(frames[1]).toEqual({ text: '', meta: { textWithoutPlan: '', plan: null } });
        publish();
        expect(frames).toHaveLength(2);
        p.stopProgress();
        updatePlan([{ step: '已停止', status: 'pending' }]);
        publish();
        expect(frames).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('emits full distinct markdown in text and structured plan + textWithoutPlan in meta', () => {
    vi.useFakeTimers();
    try {
      const frames: Array<{ text: string; meta?: TurnProgressMeta }> = [];
      const p = createTurnPresenter({
        mode: 'finalized-segments',
        startedAt: 0,
        onProgress: (frame, meta) => void frames.push({ text: frame, meta }),
      });

      p.applyToolUse({
        type: 'tool_use',
        data: {
          toolUseId: 'plan:turn-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: '拉取 PerfLab 套件', status: 'completed' },
              { step: '运行逐户烘焙核对', status: 'in_progress' },
            ],
          },
        },
      } as unknown as AgentEvent);
      p.applyToolUse(toolUse('Read', 'read-1'));
      p.flushProgress();

      const frame = frames.at(-1);
      expect(frame?.text).toContain('**1/2 · 运行逐户烘焙核对**');
      expect(frame?.text).toContain('☑ 拉取 PerfLab 套件');
      expect(frame?.text).toContain('◉ **运行逐户烘焙核对**');
      expect(frame?.text).toContain('\n\n---\n⚙️ ');
      expect(frame?.meta?.plan).toEqual({
        title: '1/2 · 运行逐户烘焙核对',
        items: [
          { content: '拉取 PerfLab 套件', status: 'completed' },
          { content: '运行逐户烘焙核对', status: 'in_progress' },
        ],
      });
      expect(frame?.meta?.textWithoutPlan).not.toContain('☑ 拉取 PerfLab 套件');
      expect(frame?.meta?.textWithoutPlan).toContain('⚙️ ');

      p.applyDone({
        type: 'done',
        data: {
          plan: [
            { step: '拉取 PerfLab 套件', status: 'completed' },
            { step: '运行逐户烘焙核对', status: 'completed' },
          ],
        },
      } as unknown as AgentEvent);
      expect(p.planSnapshot()?.title).toBe('2/2 · 运行逐户烘焙核对');
      p.stopProgress();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks Claude TaskCreate/TaskUpdate via applyToolResultFull and seeded cross-turn history', () => {
    const p = createTurnPresenter({ mode: 'buffer-replace', startedAt: 0 });
    p.seedPlanHistory([
      { role: 'user', clientId: 'u1', content: 'Run check' },
      { role: 'tool_use', clientId: 'c1', toolName: 'TaskCreate', toolUseId: 'tc-1', toolInput: { subject: '步骤一' } },
      { role: 'tool_result', clientId: 'r1', toolUseId: 'tc-1', content: { toolUseId: 'tc-1', result: 'Task #1 created successfully: 步骤一' } },
      { role: 'tool_use', clientId: 'c2', toolName: 'TaskCreate', toolUseId: 'tc-2', toolInput: { subject: '步骤二' } },
      { role: 'tool_result', clientId: 'r2', toolUseId: 'tc-2', content: { toolUseId: 'tc-2', result: 'Task #2 created successfully: 步骤二' } },
    ]);
    expect(p.planSnapshot()).toBeNull();

    p.applyToolUse({
      type: 'tool_use',
      data: { toolUseId: 'tu-1', toolName: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
    } as unknown as AgentEvent);
    p.applyToolResultFull({
      type: 'tool_result_full',
      data: { toolUseId: 'tu-1', fullText: 'Updated task #1' },
    } as unknown as AgentEvent);

    expect(p.planSnapshot()).toEqual({
      title: '1/2 · 步骤二',
      items: [
        { content: '步骤一', status: 'completed' },
        { content: '步骤二', status: 'pending' },
      ],
    });
  });

  it('merges late cross-turn history into a TaskUpdate that already arrived', () => {
    const p = createTurnPresenter({ mode: 'buffer-replace', startedAt: 0 });
    p.applyToolUse({
      type: 'tool_use',
      data: { toolUseId: 'tu-1', toolName: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
    } as unknown as AgentEvent);
    p.applyToolResultFull({
      type: 'tool_result_full',
      data: { toolUseId: 'tu-1', fullText: 'Updated task #1' },
    } as unknown as AgentEvent);
    expect(p.planSnapshot()).toBeNull();

    p.seedPlanHistory([
      { role: 'user', clientId: 'u1', content: 'Run check' },
      { role: 'tool_use', clientId: 'c1', toolName: 'TaskCreate', toolUseId: 'tc-1', toolInput: { subject: '步骤一' } },
      { role: 'tool_result', clientId: 'r1', toolUseId: 'tc-1', content: { toolUseId: 'tc-1', result: 'Task #1 created successfully: 步骤一' } },
      { role: 'tool_use', clientId: 'c2', toolName: 'TaskCreate', toolUseId: 'tc-2', toolInput: { subject: '步骤二' } },
      { role: 'tool_result', clientId: 'r2', toolUseId: 'tc-2', content: { toolUseId: 'tc-2', result: 'Task #2 created successfully: 步骤二' } },
    ]);

    expect(p.planSnapshot()).toEqual({
      title: '1/2 · 步骤二',
      items: [
        { content: '步骤一', status: 'completed' },
        { content: '步骤二', status: 'pending' },
      ],
    });
    p.stopProgress();
  });
});
