import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import {
  createTransportTimeoutReopenLoop,
  routeLinkCloseForReopen,
  shouldAbortTransportTimeoutReopen,
} from '../transportTimeoutReopen';

describe('shouldAbortTransportTimeoutReopen', () => {
  it('invalidates only the reset peer before reopen, including resets coalesced into an active attempt', () => {
    const order: string[] = [];
    const reopen = vi.fn((deviceId: string) => {
      order.push(`open:${deviceId}`);
      return new Promise(() => {});
    });
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      onReset: (deviceId) => order.push(`reset:${deviceId}`),
    });
    routeLinkCloseForReopen('transport-timeout', loop, 'affected');
    loop.trigger('affected');
    expect(order).toEqual(['reset:affected', 'open:affected', 'reset:affected']);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(loop.isActive('neighbor')).toBe(false);
    loop.dispose();
  });

  const base = {
    clientOnline: true,
    isOwner: true,
    controlDisabledLocally: false,
    hasOutboundControlIntent: true,
  };

  it('本机禁用控制/离线/待命才终止;授权输入里没有「对方被本机撤权」维度', () => {
    expect(shouldAbortTransportTimeoutReopen(base)).toBe(false);
    expect(shouldAbortTransportTimeoutReopen({ ...base, clientOnline: false })).toBe(true);
    expect(shouldAbortTransportTimeoutReopen({ ...base, isOwner: false })).toBe(true);
    expect(shouldAbortTransportTimeoutReopen({ ...base, controlDisabledLocally: true })).toBe(true);
    const keys = Object.keys(base);
    expect(keys).toEqual([
      'clientOnline',
      'isOwner',
      'controlDisabledLocally',
      'hasOutboundControlIntent',
    ]);
  });

  it('失去出站控制意图(退订最后一个 topic / 关掉最后一个窗口)即终止 —— 不在本机毫无控制意图时把链路建起来', () => {
    expect(shouldAbortTransportTimeoutReopen({
      ...base,
      hasOutboundControlIntent: false,
    })).toBe(true);
  });
});

describe('每次尝试前复查授权(而非只在 trigger 时过一次)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('退避等待期间失去出站控制意图 → 下一次尝试不再 reopen', async () => {
    let intent = true;
    const reopen = vi.fn().mockRejectedValue(new Error('peer busy'));
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => shouldAbortTransportTimeoutReopen({
        clientOnline: true,
        isOwner: true,
        controlDisabledLocally: false,
        hasOutboundControlIntent: intent,
      }),
      baseDelayMs: 10,
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(reopen).toHaveBeenCalledTimes(1);

    intent = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(loop.isActive('dev-a')).toBe(false);
  });
});

describe('routeLinkCloseForReopen', () => {
  it.each(['user', 'toggle-off', 'shutdown', 'revoked', 'future-unknown-reason', undefined])(
    '永久关闭 reason(%s)终止重开循环',
    (reason) => {
      const loop = { trigger: vi.fn(), cancel: vi.fn() };
      routeLinkCloseForReopen(reason as string | undefined, loop, 'dev-a');
      expect(loop.cancel).toHaveBeenCalledWith('dev-a');
      expect(loop.trigger).not.toHaveBeenCalled();
    },
  );

  it('transport-timeout 触发重建且不 cancel', () => {
    const loop = { trigger: vi.fn(), cancel: vi.fn() };
    routeLinkCloseForReopen('transport-timeout', loop, 'dev-a');
    expect(loop.trigger).toHaveBeenCalledWith('dev-a');
    expect(loop.cancel).not.toHaveBeenCalled();
  });
});

describe('createTransportTimeoutReopenLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('首次失败后按指数退避重试,成功即终止循环', async () => {
    const reopen = vi.fn()
      .mockRejectedValueOnce(new Error('busy'))
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(undefined);
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 1_000,
      maxAttempts: 5,
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(reopen).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(reopen).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(reopen).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(reopen).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(reopen).toHaveBeenCalledTimes(3);
    expect(loop.isActive('dev-a')).toBe(false);
  });

  it('循环进行中重复 trigger 为 no-op(per-device 去重)', async () => {
    const reopen = vi.fn().mockRejectedValue(new Error('busy'));
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 1_000,
      maxAttempts: 3,
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    loop.trigger('dev-a');
    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reopen).toHaveBeenCalledTimes(2);

    loop.trigger('dev-b');
    await vi.advanceTimersByTimeAsync(0);
    expect(reopen).toHaveBeenCalledWith('dev-b');
    loop.dispose();
  });

  it('次数耗尽后放弃并清理;之后可再次 trigger', async () => {
    const warn = vi.fn();
    const reopen = vi.fn().mockRejectedValue(new Error('offline'));
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 100,
      maxAttempts: 2,
      log: { info: vi.fn(), warn },
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(reopen).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reopen).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gave up'));
    expect(loop.isActive('dev-a')).toBe(false);

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(reopen).toHaveBeenCalledTimes(3);
    loop.dispose();
  });

  it('reopen 同步 throw 转入失败退避分支,不成为未捕获异常并最终收口', async () => {
    let calls = 0;
    const reopen = vi.fn((): Promise<unknown> => {
      calls += 1;
      if (calls === 1) throw new Error('sync throw');
      if (calls === 2) return Promise.reject(new Error('async fail'));
      return Promise.resolve(undefined);
    });
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 100,
      maxAttempts: 5,
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.isActive('dev-a')).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    expect(reopen).toHaveBeenCalledTimes(3);
    expect(loop.isActive('dev-a')).toBe(false);
  });

  it('旧代 reopen 晚到的回调不得影响新一代循环(cancel 后重触发)', async () => {
    const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    const reopen = vi.fn(() => new Promise<void>((resolve, reject) => {
      pending.push({ resolve: () => resolve(), reject });
    }));
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 100,
      maxAttempts: 3,
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    loop.cancel('dev-a');
    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(reopen).toHaveBeenCalledTimes(2);

    pending[0].reject(new Error('stale failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.isActive('dev-a')).toBe(true);

    pending[1].reject(new Error('busy'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(reopen).toHaveBeenCalledTimes(3);

    loop.cancel('dev-a');
    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    pending[2].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.isActive('dev-a')).toBe(true);
    loop.dispose();
  });

  it('shouldAbort(撤权/待命/离线)与 cancel/dispose 都终止循环', async () => {
    let abort = false;
    const reopen = vi.fn().mockRejectedValue(new Error('busy'));
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => abort,
      baseDelayMs: 100,
      maxAttempts: 10,
    });

    loop.trigger('dev-a');
    await vi.advanceTimersByTimeAsync(0);
    abort = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(loop.isActive('dev-a')).toBe(false);

    abort = false;
    loop.trigger('dev-b');
    await vi.advanceTimersByTimeAsync(0);
    loop.cancel('dev-b');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reopen.mock.calls.filter(([d]) => d === 'dev-b')).toHaveLength(1);

    loop.trigger('dev-c');
    loop.trigger('dev-d');
    await vi.advanceTimersByTimeAsync(0);
    loop.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.isActive('dev-c')).toBe(false);
    expect(loop.isActive('dev-d')).toBe(false);
  });
});

describe('successful recovery notifications', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it('notifies only the recovered peer after a failed first attempt', async () => {
    const onReopened = vi.fn();
    const reopen = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    const loop = createTransportTimeoutReopenLoop({ reopen, onReopened, shouldAbort: () => false, baseDelayMs: 10 });
    loop.trigger('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(onReopened).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(onReopened.mock.calls).toEqual([['a']]);
    expect(loop.isActive('a')).toBe(false);
    expect(loop.isActive('b')).toBe(false);
  });
  it('ignores success from a cancelled generation', async () => {
    let resolve!: () => void;
    const onReopened = vi.fn();
    const loop = createTransportTimeoutReopenLoop({ reopen: () => new Promise<void>(r => { resolve = r; }), onReopened, shouldAbort: () => false });
    loop.trigger('a'); loop.cancel('a');
    resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(onReopened).not.toHaveBeenCalled();
  });
});

describe('disconnect abort gating and permanent error convergence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('clears the loop immediately when shouldAbort turns true during an in-flight failed reopen', async () => {
    let rejectFirst!: (err: Error) => void;
    let aborted = false;
    const reopen = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValue(undefined);
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => aborted,
      baseDelayMs: 100,
      maxAttempts: 5,
    });

    try {
      loop.trigger('dev-a');
      expect(reopen).toHaveBeenCalledTimes(1);

      aborted = true;
      rejectFirst(new DeviceLinkError('NOT_CONNECTED', 'relay disconnected'));
      await vi.advanceTimersByTimeAsync(0);

      expect(loop.isActive('dev-a')).toBe(false);

      aborted = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reopen).toHaveBeenCalledTimes(1);
    } finally {
      loop.dispose();
    }
  });

  it.each([
    ['ACCESS_REVOKED', () => new DeviceLinkError('ACCESS_REVOKED', 'revoked')],
    ['REMOTE_DISABLED', () => new DeviceLinkError('REMOTE_DISABLED', 'disabled')],
    ['VERSION_MISMATCH', () => new DeviceLinkError('VERSION_MISMATCH', 'version mismatch')],
    ['CHANNEL_NOT_ALLOWED', () => new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel blocked')],
    ['UNSUPPORTED_CAPABILITY', () => Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED_CAPABILITY' })],
    ['DEVICE_LINK_CONTROL_DISABLED', () => new Error('[DEVICE_LINK_CONTROL_DISABLED] local disabled')],
    ['DEVICE_LINK_STANDBY', () => new Error('[DEVICE_LINK_STANDBY] owned by another instance')],
  ])('converges immediately without backoff retry on terminal error %s', async (_label, makeError) => {
    const warn = vi.fn();
    const reopen = vi.fn().mockRejectedValue(makeError());
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 50,
      maxAttempts: 5,
      log: { info: vi.fn(), warn },
    });

    try {
      loop.trigger('dev-a');
      await vi.advanceTimersByTimeAsync(0);

      expect(reopen).toHaveBeenCalledTimes(1);
      expect(loop.isActive('dev-a')).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(reopen).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      loop.dispose();
    }
  });

  it('continues exponential backoff retry on transient DeviceLinkError codes', async () => {
    const reopen = vi.fn()
      .mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'peer offline'))
      .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'))
      .mockResolvedValueOnce(undefined);
    const loop = createTransportTimeoutReopenLoop({
      reopen,
      shouldAbort: () => false,
      baseDelayMs: 50,
      maxAttempts: 5,
    });

    try {
      loop.trigger('dev-a');
      await vi.advanceTimersByTimeAsync(0);
      expect(reopen).toHaveBeenCalledTimes(1);
      expect(loop.isActive('dev-a')).toBe(true);

      await vi.advanceTimersByTimeAsync(50);
      expect(reopen).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(reopen).toHaveBeenCalledTimes(3);
      expect(loop.isActive('dev-a')).toBe(false);
    } finally {
      loop.dispose();
    }
  });
});
