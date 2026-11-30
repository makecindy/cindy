import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { createOrcaWorkerResumeScheduler } from '../orcaWorkerResumeScheduler';

describe('createOrcaWorkerResumeScheduler', () => {
  it('shares one in-flight resume per session and clears it when settled', async () => {
    let release!: (value: boolean) => void;
    const resume = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
    });

    const first = scheduler.request({ sessionId: 'worker-1' });
    const second = scheduler.request({ sessionId: 'worker-1' });

    expect(second).toBe(first);
    expect(scheduler.pendingCount()).toBe(1);
    expect(resume).toHaveBeenCalledTimes(1);

    release(true);
    await expect(first).resolves.toBe(true);
    expect(scheduler.pendingCount()).toBe(0);

    // A settled entry must not be reused: the next request starts a fresh resume.
    resume.mockResolvedValueOnce(false);
    await expect(scheduler.request({ sessionId: 'worker-1' })).resolves.toBe(false);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('runs resume inside the injected per-session lock', async () => {
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockEntered = false;
    const resume = vi.fn(async () => true);
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: async (_sessionId, task) => {
        lockEntered = true;
        await lockGate;
        return task();
      },
    });

    const pending = scheduler.request({ sessionId: 'worker-1' });
    await Promise.resolve();

    expect(lockEntered).toBe(true);
    expect(resume).not.toHaveBeenCalled();

    releaseLock();
    await expect(pending).resolves.toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('resumes different sessions without coupling them', async () => {
    const releases = new Map<string, (value: boolean) => void>();
    const resume = vi.fn(
      (target: { sessionId: string }) =>
        new Promise<boolean>((resolve) => {
          releases.set(target.sessionId, resolve);
        }),
    );
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
    });

    const first = scheduler.request({ sessionId: 'worker-1' });
    const second = scheduler.request({ sessionId: 'worker-2' });

    expect(resume).toHaveBeenCalledTimes(2);
    expect(scheduler.pendingCount()).toBe(2);

    releases.get('worker-2')?.(true);
    await expect(second).resolves.toBe(true);
    expect(scheduler.pendingCount()).toBe(1);

    releases.get('worker-1')?.(false);
    await expect(first).resolves.toBe(false);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('reports background failures without rejecting and retries next time', async () => {
    const onError = vi.fn();
    const resume = vi
      .fn(async () => true)
      .mockRejectedValueOnce(new Error('boot failed'))
      .mockResolvedValueOnce(true);
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
    });

    expect(() => scheduler.requestInBackground({ sessionId: 'worker-1' }, onError)).not.toThrow();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(scheduler.pendingCount()).toBe(0);

    await expect(scheduler.request({ sessionId: 'worker-1' })).resolves.toBe(true);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('aborts a cancelled resume before it starts booting', async () => {
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const resume = vi.fn(async (_target: unknown, isCancelled: () => boolean) => {
      return !isCancelled();
    });
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: async (_sessionId, task) => {
        await lockGate;
        return task();
      },
    });

    const pending = scheduler.request({ sessionId: 'worker-1' });
    await Promise.resolve();
    scheduler.cancel('worker-1');
    releaseLock();

    await expect(pending).resolves.toBe(false);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]?.[1]?.()).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('lets the resume implementation observe cancellation after bootstrap', async () => {
    let releaseBoot!: () => void;
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    const resume = vi.fn(async (_target: unknown, isCancelled: () => boolean) => {
      await bootGate;
      return !isCancelled();
    });
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
    });

    const pending = scheduler.request({ sessionId: 'worker-1' });
    await Promise.resolve();
    scheduler.cancel('worker-1');
    releaseBoot();

    await expect(pending).resolves.toBe(false);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('keeps a cancelled in-flight entry deduplicated until it settles', async () => {
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const resume = vi.fn(async (_target: unknown, isCancelled: () => boolean) => !isCancelled());
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: async (_sessionId, task) => {
        await lockGate;
        return task();
      },
    });

    const first = scheduler.request({ sessionId: 'worker-1' });
    await Promise.resolve();
    scheduler.cancel('worker-1');
    const second = scheduler.request({ sessionId: 'worker-1' });
    expect(second).toBe(first);
    expect(resume).toHaveBeenCalledTimes(0);

    releaseLock();
    await expect(first).resolves.toBe(false);
    expect(scheduler.pendingCount()).toBe(0);

    // A settled cancelled entry must not poison the next request.
    await expect(scheduler.request({ sessionId: 'worker-1' })).resolves.toBe(true);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('forwards the authority check guard into the resume implementation', async () => {
    const assertCurrent = vi.fn(async () => undefined);
    const resume = vi.fn(
      async (_target: unknown, _isCancelled: () => boolean, _assertCurrent?: () => Promise<void>) =>
        true,
    );
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
    });

    scheduler.requestInBackground({ sessionId: 'worker-1' }, () => undefined, { assertCurrent });

    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume.mock.calls[0]?.[2]).toBe(assertCurrent);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('yields to a send that is already using the session', async () => {
    const resume = vi.fn(async () => true);
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
      // 用户直发已拿到 / 已排队同一会话锁。
      hasActiveSend: (sessionId) => sessionId === 'worker-1',
    });

    await expect(scheduler.request({ sessionId: 'worker-1' })).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
    expect(scheduler.pendingCount()).toBe(0);

    // 别的会话不受影响。
    await expect(scheduler.request({ sessionId: 'worker-2' })).resolves.toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('queues a send behind a wake that already holds the lock', async () => {
    // 反过来的一格：预热先拿到锁时，后到的发送不插队、等它冷启动完 —— 实现没有抢占，
    // 所以不变量只能写「跳过尚未开始的预热」，不能写「发送优先于预热」。
    const order: string[] = [];
    let releaseResume!: (value: boolean) => void;
    const resumeGate = new Promise<boolean>((resolve) => {
      releaseResume = resolve;
    });
    const tails = new Map<string, Promise<unknown>>();
    const withSessionLock = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
      const previous = tails.get(sessionId) ?? Promise.resolve();
      const next = previous.then(task);
      tails.set(
        sessionId,
        next.catch(() => undefined),
      );
      return next;
    };
    const scheduler = createOrcaWorkerResumeScheduler({
      resume: async () => {
        order.push('resume');
        return resumeGate;
      },
      withSessionLock,
    });

    const warm = scheduler.request({ sessionId: 'worker-1' });
    await Promise.resolve();
    await Promise.resolve();

    const send = withSessionLock('worker-1', async () => {
      order.push('send');
      return 'sent';
    });
    await Promise.resolve();
    await Promise.resolve();
    // 发送还没跑：它在等预热那把锁。
    expect(order).toEqual(['resume']);

    releaseResume(true);
    await expect(warm).resolves.toBe(true);
    await expect(send).resolves.toBe('sent');
    // 两条都只各跑一次，顺序是预热在前。
    expect(order).toEqual(['resume', 'send']);
  });

  it('shares the in-flight wake instead of yielding to its own lock', async () => {
    // 预热自己持锁时 hasActiveSend 也为真：第二次请求必须共享第一次的 promise，
    // 而不是立刻返回 false 让调用方以为唤醒失败了。
    let release!: (value: boolean) => void;
    let warmingUp = false;
    const gate = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const resume = vi.fn(async () => {
      warmingUp = true;
      return gate;
    });
    const scheduler = createOrcaWorkerResumeScheduler({
      resume,
      withSessionLock: (_sessionId, task) => task(),
      hasActiveSend: () => warmingUp,
    });

    const first = scheduler.request({ sessionId: 'worker-1' });
    await Promise.resolve();
    expect(warmingUp).toBe(true);

    const second = scheduler.request({ sessionId: 'worker-1' });
    expect(resume).toHaveBeenCalledTimes(1);

    release(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('ignores cancel for sessions without an in-flight resume', () => {
    const scheduler = createOrcaWorkerResumeScheduler({
      resume: async () => true,
      withSessionLock: (_sessionId, task) => task(),
    });
    expect(() => scheduler.cancel('worker-1')).not.toThrow();
    expect(scheduler.pendingCount()).toBe(0);
  });

  /**
   * 让路依赖必须每个装配点都接。
   *
   * Bug 依据：desktop 装配点接入了 `hasActiveSend`，host 装配点（远程/手机控制走这条）漏了，
   * 预热占锁挡住直发的问题在那一边继续存在。
   * 覆盖缺口：没有测试固定「装配点都必须注入让路依赖」。
   * 最小失败输入：新增或保留一个 `createOrcaWorkerResumeScheduler({...})` 调用没有 `hasActiveSend`。
   * tier: guard（跨文件契约）。
   */
  it('wires the send-priority dependency at every assembly point', () => {
    const sources = [
      '../../../main/maker-ipc/register.ts',
      '../../../../../host/src/agent/orca.ts',
    ];
    const missing = sources.filter((relativePath) => {
      const source = readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
      const at = source.lastIndexOf('createOrcaWorkerResumeScheduler');
      if (at < 0) return false; // 该文件不再装配调度器，交由调用点存在性决定
      return !source.slice(at, at + 2000).includes('hasActiveSend');
    });

    expect(missing, `装配点缺少 hasActiveSend：${missing.join(', ')}`).toEqual([]);
  });
});
